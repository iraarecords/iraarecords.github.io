// OBD アダプター（ELM327）に命令を送り、車から電池残量を読む。
// ここは Bluetooth にも画面にも依存しない。アダプターとの入出力は transport として受け取る:
//   { write(text): Promise, onData(fn(text)), close(): Promise }

/** 利用者にそのまま見せられる文面を持つエラー。 */
export class ObdError extends Error {}

/**
 * 残量の読み取り方の候補。上から順に試す。
 *
 * 2026年改良の bZ4X は 29bit の CAN（ZEVonUDS）で応答するという報告があり、それ以前のモデルは
 * 11bit の CAN で応答する。どちらの報告も実車 1 台ずつの記録なので、決め打ちにせず全部を試して、
 * メーターと同じ値を返すものを利用者に選んでもらう。
 *
 * - becm29 / std29: WiCAN の 2026 年 bZ4X 用プロファイルの報告
 *   https://github.com/meatpiHQ/wican-fw/issues/1105
 * - display11 / charge11 / hv11 / becm11: OBDb の bZ4X 用信号定義
 *   https://github.com/OBDb/Toyota-bZ4X
 * - std11: OBD-II 共通の PID 5B（駆動用電池の残量）
 *
 * protocol は ELM327 の番号（6 = 11bit・500kbps、7 = 29bit・500kbps）。
 * 値は応答の先頭 1 バイトで、scale を掛けると % になる。
 */
export const SOC_METHODS = Object.freeze([
  {
    id: 'becm29',
    label: '電池のコンピューター（2026年モデルの方式）',
    protocol: '7',
    setup: ['ATCP18', 'ATSHDA62E0', 'ATCRA18DAE062'],
    request: '22F45B',
    scale: 100 / 255,
  },
  {
    id: 'std29',
    label: '共通規格（2026年モデルの方式）',
    protocol: '7',
    setup: ['ATCP18', 'ATSHDB33F1', 'ATAR'],
    request: '22F45B',
    scale: 100 / 255,
  },
  {
    id: 'display11',
    label: 'メーター表示用の値',
    protocol: '6',
    setup: ['ATSH745', 'ATCRA74D'],
    request: '221739',
    scale: 1,
  },
  {
    id: 'charge11',
    label: '充電制御の値',
    protocol: '6',
    setup: ['ATSH745', 'ATCRA74D'],
    request: '221738',
    scale: 1,
  },
  {
    id: 'hv11',
    label: '駆動用電池の値',
    protocol: '6',
    setup: ['ATSH7D2', 'ATCRA7DA'],
    request: '221F5B',
    scale: 100 / 255,
  },
  {
    id: 'becm11',
    label: '電池のコンピューター（従来の方式）',
    protocol: '6',
    setup: ['ATSH747', 'ATCRA74F'],
    request: '221F5B',
    scale: 100 / 255,
  },
  {
    id: 'std11',
    label: '共通規格（従来の方式）',
    protocol: '6',
    setup: ['ATSH7DF', 'ATAR'],
    request: '015B',
    scale: 100 / 255,
  },
]);

/** 車に送ってよい要求。値を読むだけのもの（現在値・車両情報・識別子指定の読み出し）に限る。 */
const READ_ONLY_REQUEST = /^(01[0-9A-F]{2}|09[0-9A-F]{2}|22[0-9A-F]{4})$/;

/** ELM327 が返すエラーの文言。長いものを先に並べる。 */
const ELM_ERRORS = [
  'UNABLE TO CONNECT',
  'BUFFER FULL',
  'CAN ERROR',
  'BUS ERROR',
  'BUS BUSY',
  'DATA ERROR',
  'FB ERROR',
  'ACT ALERT',
  'LP ALERT',
  'LV RESET',
  'NO DATA',
  'STOPPED',
  'ERROR',
];

const squash = (s) => String(s).replace(/\s+/g, '').toUpperCase();

/**
 * ELM327 の応答（プロンプト「>」まで）を読み解く。
 * lines: 意味のある行すべて。data: 16進のデータ行（空白なし）。text: それ以外の行。
 * error: ELM327 が返したエラー（命令を知らないときは '?'）。
 */
export function parseReply(raw, command = '') {
  const echo = squash(command);
  const lines = String(raw)
    .replace(/>/g, '')
    .split(/[\r\n]+/)
    .map((l) => l.trim())
    .filter((l) => l && !(echo && squash(l) === echo));
  const data = [];
  const text = [];
  const frames = []; // 複数フレームの応答（「0:」「1:」で始まる行）をつなぐ
  let error = null;
  for (const line of lines) {
    const upper = line.toUpperCase();
    if (upper === '?') {
      error = error || '?';
      continue;
    }
    if (upper.startsWith('SEARCHING')) continue;
    const known = ELM_ERRORS.find((e) => upper.includes(e));
    if (known) {
      error = error || known;
      continue;
    }
    const packed = upper.replace(/\s+/g, '');
    const frame = /^[0-9A-F]:((?:[0-9A-F]{2})+)$/.exec(packed);
    if (frame) frames.push(frame[1]);
    else if (/^(?:[0-9A-F]{2})+$/.test(packed)) data.push(packed);
    else text.push(line);
  }
  if (frames.length) data.push(frames.join(''));
  return { lines, data, text, error };
}

/** 要求に対する肯定応答の先頭部分。「22F45B」なら「62F45B」。 */
export function positivePrefix(request) {
  const r = squash(request);
  const service = (parseInt(r.slice(0, 2), 16) + 0x40).toString(16).toUpperCase().padStart(2, '0');
  return service + r.slice(2);
}

/** データ行の中から、要求に対する肯定応答を探し、先頭部分を除いた中身のバイト列を返す。 */
export function findPayload(dataLines, request) {
  const prefix = positivePrefix(request);
  for (const line of dataLines) {
    if (!line.startsWith(prefix)) continue;
    const hex = line.slice(prefix.length);
    const bytes = [];
    for (let i = 0; i + 1 < hex.length; i += 2) bytes.push(parseInt(hex.slice(i, i + 2), 16));
    return bytes;
  }
  return null;
}

/** 否定応答（7F + サービス番号 + 理由）があれば、理由の番号を返す。なければ null。 */
export function negativeCode(dataLines, request) {
  const prefix = `7F${squash(request).slice(0, 2)}`;
  for (const line of dataLines) {
    if (line.startsWith(prefix) && line.length >= 6) return parseInt(line.slice(4, 6), 16);
  }
  return null;
}

/** ELM327 と 1 命令ずつやりとりする。 */
export class Elm327 {
  constructor(transport, { log = () => {}, timeoutMs = 4000, resetTimeoutMs = 6000, requestTimeoutMs = 8000 } = {}) {
    this.transport = transport;
    this.log = log;
    this.timeoutMs = timeoutMs;
    this.resetTimeoutMs = resetTimeoutMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.buffer = '';
    this.waiting = null;
    this.version = '';
    this.savedProtocol = null; // 使い始める前の通信方式の設定。終わったら戻す
    this.unresponsive = false; // 応答が途絶えた。これ以上は命令を送らない
    transport.onData((text) => this.receive(text));
  }

  receive(text) {
    this.buffer += text;
    if (!this.waiting || !this.buffer.includes('>')) return;
    const done = this.waiting;
    this.waiting = null;
    const raw = this.buffer;
    this.buffer = '';
    done(raw);
  }

  /** 命令を 1 つ送り、プロンプト「>」が返るまで待つ。 */
  async command(cmd, { timeoutMs = this.timeoutMs } = {}) {
    if (this.waiting) throw new Error('前の命令の応答を待っている途中です');
    this.buffer = '';
    let timer = null;
    const reply = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        this.waiting = null;
        this.unresponsive = true;
        reject(new ObdError('アダプターから応答がありません。アダプターが車に挿さっているか確かめて、もう一度試してください。'));
      }, timeoutMs);
      this.waiting = resolve;
    });
    let raw;
    try {
      await this.transport.write(`${cmd}\r`);
      raw = await reply;
    } catch (err) {
      this.waiting = null;
      this.log(`${cmd} → （応答なし）`);
      throw err;
    } finally {
      clearTimeout(timer);
    }
    const parsed = parseReply(raw, cmd);
    this.log(`${cmd} → ${parsed.lines.join(' / ') || '（空）'}`);
    return parsed;
  }

  /** 車への要求を送る。読み出しだけに限る。 */
  async request(hex, options) {
    const req = squash(hex);
    if (!READ_ONLY_REQUEST.test(req)) throw new Error(`読み出し以外の要求は送りません: ${req}`);
    return this.command(req, { timeoutMs: this.requestTimeoutMs, ...options });
  }

  /** アダプターを初期化して、応答を扱いやすい形（エコーなし・空白なし・ヘッダーなし）にそろえる。 */
  async init() {
    try {
      const reset = await this.command('ATZ', { timeoutMs: this.resetTimeoutMs });
      this.version = reset.text.find((l) => /ELM|OBD|STN/i.test(l)) || '';
    } catch (err) {
      if (!(err instanceof ObdError)) throw err;
      // リセットに応答しないアダプターがある。次の命令にも応答しなければ、そこで失敗にする
      this.unresponsive = false;
    }
    for (const cmd of ['ATE0', 'ATL0', 'ATS0', 'ATH0', 'ATST64']) await this.command(cmd);
    const current = await this.command('ATDPN');
    const number = squash(current.lines[0] || '');
    this.savedProtocol = /^A?[0-9A-C]$/.test(number) ? number : '0';
    await this.command('ATRV'); // 車の12V電池の電圧。記録に残すため
  }

  /**
   * 候補の 1 つで残量を読む。
   * 返り値: { method, ok, valuePct, raw, error, negative, reason }
   * reason は失敗の種類: 'adapter'（アダプターが命令を知らない）、'bus'（車と通信できない）、
   * 'silent'（応答なし）、'refused'（車が断った）、'unknown'。
   */
  async readSoc(method) {
    const out = { method, ok: false, valuePct: null, raw: '', error: null, negative: null, reason: '' };
    const protocol = await this.command(`ATSP${method.protocol}`);
    if (protocol.error === '?') return { ...out, reason: 'adapter', error: '?' };
    for (const cmd of method.setup) {
      const r = await this.command(cmd);
      if (r.error !== '?') continue;
      // 受信する相手の指定（ATCRA）を知らないアダプターは、自動の受信設定で試す
      if (cmd.startsWith('ATCRA')) await this.command('ATAR');
      else return { ...out, reason: 'adapter', error: '?' };
    }
    const reply = await this.request(method.request);
    out.raw = reply.lines.join(' / ');
    out.error = reply.error;
    const payload = findPayload(reply.data, method.request);
    if (payload && payload.length) {
      out.ok = true;
      out.valuePct = payload[0] * method.scale;
      return out;
    }
    out.negative = negativeCode(reply.data, method.request);
    if (out.negative !== null) out.reason = 'refused';
    else if (reply.error === '?') out.reason = 'adapter';
    else if (reply.error === 'NO DATA') out.reason = 'silent';
    else if (reply.error) out.reason = 'bus';
    else out.reason = 'unknown';
    return out;
  }

  /** 受信の設定と通信方式を、使い始める前の状態に戻す。失敗しても先へ進む。 */
  async restore() {
    if (this.unresponsive) return;
    try {
      await this.command('ATAR');
      await this.command(`ATSP${this.savedProtocol || '0'}`);
    } catch {
      /* 切断済みなど。戻せなくても、次に使うアプリが自分で設定し直す */
    }
  }
}

/** 候補を順に試す。onProgress(i, n) は i 番目（0 始まり）を試す直前に呼ぶ。 */
export async function probeSoc(elm, methods = SOC_METHODS, onProgress = () => {}) {
  const results = [];
  for (let i = 0; i < methods.length; i++) {
    onProgress(i, methods.length);
    results.push(await elm.readSoc(methods[i]));
  }
  return results;
}

/**
 * どの候補でも読めなかったときの、原因の見立て。
 * 'adapter': アダプターが必要な命令を知らない。'car-off': 車と通信できていない（電源が入っていないなど）。
 * 'no-answer': 車とは通信できているが、残量の値を返す相手がいない。
 */
export function failureKind(results) {
  if (results.length && results.every((r) => r.reason === 'adapter')) return 'adapter';
  if (results.length && results.every((r) => r.reason === 'bus' || r.reason === 'adapter')) return 'car-off';
  return 'no-answer';
}

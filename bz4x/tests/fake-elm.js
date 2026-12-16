// テスト用の模擬 ELM327 と、その先につながる模擬の車。
// 画面のテスト（ブラウザに流し込む）でも使うので、ほかのファイルには依存させない。

export class FakeElm {
  /**
   * car.answers: { '29:DA62E0:22F45B': ['62F45BB8'], '11:745:221739': ['62173948'] } のように、
   *   「ID の長さ:ヘッダー:要求」ごとの応答行。
   * car.off: true なら車の電源が入っていない（CAN ERROR）。
   * quirks.noCra: ATCRA を知らない。quirks.silent: 何も返さない。quirks.noReset: ATZ にだけ応答しない。
   */
  constructor({ car = {}, quirks = {} } = {}) {
    this.car = { answers: {}, off: false, ...car };
    this.quirks = quirks;
    this.echo = true;
    this.protocol = 'A6';
    this.header = '';
    this.filter = '';
    this.received = [];
  }

  /** 命令 1 行（改行なし）を受け取り、アダプターが返す文字列（プロンプトまで）を返す。返さないときは null。 */
  handle(line) {
    const cmd = line.replace(/\s+/g, '').toUpperCase();
    this.received.push(cmd);
    if (this.quirks.silent) return null;
    if (cmd === 'ATZ' && this.quirks.noReset) return null;
    const prefix = this.echo ? `${line}\r` : '';
    return `${prefix}${this.answer(cmd)}\r\r>`;
  }

  answer(cmd) {
    if (cmd === 'ATZ') {
      this.echo = true;
      this.header = '';
      this.filter = '';
      return '\r\rELM327 v1.5';
    }
    if (cmd === 'ATE0') {
      this.echo = false;
      return 'OK';
    }
    if (cmd === 'ATDPN') return this.protocol;
    if (cmd === 'ATRV') return '12.4V';
    if (/^ATSP[0-9A-C]{1,2}$/.test(cmd)) {
      this.protocol = cmd.slice(4);
      return 'OK';
    }
    if (cmd.startsWith('ATSH')) {
      this.header = cmd.slice(4);
      return 'OK';
    }
    if (cmd.startsWith('ATCRA')) {
      if (this.quirks.noCra) return '?';
      this.filter = cmd.slice(5);
      return 'OK';
    }
    if (cmd === 'ATAR') {
      this.filter = '';
      return 'OK';
    }
    if (/^AT(L0|S0|H0|ST[0-9A-F]{2}|CP[0-9A-F]{2}|D)$/.test(cmd)) return 'OK';
    if (cmd.startsWith('AT')) return '?';
    if (!/^([0-9A-F]{2})+$/.test(cmd)) return '?';
    if (this.car.off) return 'CAN ERROR';
    const bits = this.protocol.replace('A', '') === '7' ? '29' : '11';
    const lines = this.car.answers[`${bits}:${this.header}:${cmd}`];
    return lines ? lines.join('\r') : 'NO DATA';
  }
}

/** FakeElm を obd.js の transport につなぐ。応答は BLE と同じように 20 文字ずつに分けて届ける。 */
export function fakeTransport(elm, { chunk = 20 } = {}) {
  let listener = () => {};
  return {
    name: 'FAKE-OBD',
    closed: false,
    async write(text) {
      const reply = elm.handle(text.replace(/\r$/, ''));
      if (reply === null) return;
      setTimeout(() => {
        for (let i = 0; i < reply.length; i += chunk) listener(reply.slice(i, i + chunk));
      }, 0);
    },
    onData(fn) {
      listener = fn;
    },
    async close() {
      this.closed = true;
    },
  };
}

/** 2026年モデルの報告どおりに応答する車。残量は 72.2%（0xB8）。 */
export const CAR_2026 = {
  answers: {
    '29:DA62E0:22F45B': ['62F45BB8'],
    '29:DB33F1:22F45B': ['62F45BB8', '7F2231'],
  },
};

/** 従来モデルの信号定義どおりに応答する車。メーター表示 70%、電池の値 72.2%。 */
export const CAR_2025 = {
  answers: {
    '11:745:221739': ['62173946'],
    '11:745:221738': ['62173848'],
    '11:7D2:221F5B': ['621F5BB8'],
    '11:747:221F5B': ['7F2231'],
  },
};

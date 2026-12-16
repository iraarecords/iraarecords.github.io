import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SOC_METHODS,
  ObdError,
  Elm327,
  parseReply,
  positivePrefix,
  findPayload,
  negativeCode,
  probeSoc,
  failureKind,
} from '../js/obd.js';
import { FakeElm, fakeTransport, CAR_2026, CAR_2025 } from './fake-elm.js';

const FAST = { timeoutMs: 40, resetTimeoutMs: 40, requestTimeoutMs: 40 };
const session = (options, log = []) => {
  const elm = new FakeElm(options);
  const transport = fakeTransport(elm);
  return { fake: elm, transport, log, elm327: new Elm327(transport, { ...FAST, log: (l) => log.push(l) }) };
};
const byId = (results) => Object.fromEntries(results.map((r) => [r.method.id, r]));

test('応答の読み解き: エコー・空白・プロンプトを除く', () => {
  const r = parseReply('22F45B\r62 F4 5B B8 \r\r>', '22F45B');
  assert.deepEqual(r.data, ['62F45BB8']);
  assert.equal(r.error, null);
});

test('応答の読み解き: エラーの文言', () => {
  assert.equal(parseReply('NO DATA\r\r>').error, 'NO DATA');
  assert.equal(parseReply('SEARCHING...\rUNABLE TO CONNECT\r\r>').error, 'UNABLE TO CONNECT');
  assert.equal(parseReply('CAN ERROR\r\r>').error, 'CAN ERROR');
  assert.equal(parseReply('?\r\r>').error, '?');
  assert.equal(parseReply('BUS INIT: ...ERROR\r\r>').error, 'ERROR');
});

test('応答の読み解き: 探索中の表示のあとにデータが来る', () => {
  const r = parseReply('SEARCHING...\r41 5B 80\r\r>', '015B');
  assert.deepEqual(r.data, ['415B80']);
  assert.equal(r.error, null);
});

test('応答の読み解き: 文字の行とデータの行を分ける', () => {
  const r = parseReply('ATZ\r\r\rELM327 v1.5\r\r>', 'ATZ');
  assert.deepEqual(r.text, ['ELM327 v1.5']);
  assert.deepEqual(r.data, []);
  assert.deepEqual(parseReply('12.4V\r\r>').text, ['12.4V']);
});

test('応答の読み解き: 複数フレームの応答を 1 つにつなぐ', () => {
  const r = parseReply('00A\r0:6290801234\r1:56789ABCDE\r\r>', '229080');
  assert.deepEqual(r.data, ['629080123456789ABCDE']);
});

test('肯定応答の先頭部分と中身', () => {
  assert.equal(positivePrefix('22F45B'), '62F45B');
  assert.equal(positivePrefix('015b'), '415B');
  assert.deepEqual(findPayload(['7F2231', '62F45BB8'], '22F45B'), [0xb8]);
  assert.deepEqual(findPayload(['621739460102'], '221739'), [0x46, 1, 2]);
  assert.equal(findPayload(['7F2231'], '22F45B'), null);
  // 別の要求への応答を取り違えない
  assert.equal(findPayload(['621738FF'], '221739'), null);
});

test('否定応答の理由', () => {
  assert.equal(negativeCode(['7F2231'], '22F45B'), 0x31);
  assert.equal(negativeCode(['62F45BB8'], '22F45B'), null);
  assert.equal(negativeCode(['7F0111'], '22F45B'), null);
});

test('候補の定義: 読み出しの要求だけで、id が重複しない', () => {
  const ids = new Set(SOC_METHODS.map((m) => m.id));
  assert.equal(ids.size, SOC_METHODS.length);
  for (const m of SOC_METHODS) {
    assert.match(m.request, /^(015B|22[0-9A-F]{4})$/);
    assert.ok(['6', '7'].includes(m.protocol));
    for (const cmd of m.setup) assert.match(cmd, /^AT(CP18|SH[0-9A-F]{3,6}|CRA[0-9A-F]{3,8}|AR)$/);
  }
});

test('初期化: 応答の形式をそろえ、元の通信方式を覚える', async () => {
  const s = session({ car: CAR_2026 });
  await s.elm327.init();
  assert.equal(s.elm327.version, 'ELM327 v1.5');
  assert.equal(s.elm327.savedProtocol, 'A6');
  assert.deepEqual(s.fake.received, ['ATZ', 'ATE0', 'ATL0', 'ATS0', 'ATH0', 'ATST64', 'ATDPN', 'ATRV']);
  assert.ok(s.log.some((l) => l.includes('12.4V')));
});

test('2026年モデルの方式で残量を読む', async () => {
  const s = session({ car: CAR_2026 });
  await s.elm327.init();
  const results = byId(await probeSoc(s.elm327));
  assert.equal(results.becm29.ok, true);
  assert.ok(Math.abs(results.becm29.valuePct - 72.16) < 0.01);
  // 複数のコンピューターが答えても、肯定応答を拾う
  assert.equal(results.std29.ok, true);
  for (const id of ['display11', 'charge11', 'hv11', 'becm11', 'std11']) {
    assert.equal(results[id].ok, false);
    assert.equal(results[id].reason, 'silent');
  }
});

test('従来の方式で残量を読む。メーター表示用の値はそのまま % になる', async () => {
  const s = session({ car: CAR_2025 });
  await s.elm327.init();
  const results = byId(await probeSoc(s.elm327));
  assert.equal(results.display11.valuePct, 70);
  assert.equal(results.charge11.valuePct, 72);
  assert.ok(Math.abs(results.hv11.valuePct - 72.16) < 0.01);
  assert.equal(results.becm11.ok, false);
  assert.equal(results.becm11.reason, 'refused');
  assert.equal(results.becm11.negative, 0x31);
  assert.equal(results.becm29.ok, false);
});

test('読み取りの前に、通信方式・送り先・受信相手をその候補のものに設定する', async () => {
  const s = session({ car: CAR_2026 });
  await s.elm327.init();
  s.fake.received.length = 0;
  await s.elm327.readSoc(SOC_METHODS.find((m) => m.id === 'becm29'));
  assert.deepEqual(s.fake.received, ['ATSP7', 'ATCP18', 'ATSHDA62E0', 'ATCRA18DAE062', '22F45B']);
});

test('終わったら、受信の設定と通信方式を元に戻す', async () => {
  const s = session({ car: CAR_2026 });
  await s.elm327.init();
  await s.elm327.readSoc(SOC_METHODS[0]);
  assert.equal(s.fake.protocol, '7');
  await s.elm327.restore();
  assert.equal(s.fake.protocol, 'A6');
  assert.equal(s.fake.filter, '');
});

test('車の電源が入っていないとき', async () => {
  const s = session({ car: { off: true } });
  await s.elm327.init();
  const results = await probeSoc(s.elm327);
  assert.ok(results.every((r) => !r.ok && r.reason === 'bus'));
  assert.equal(failureKind(results), 'car-off');
});

test('車は動いているが、どの候補にも応答がないとき', async () => {
  const s = session({ car: {} });
  await s.elm327.init();
  const results = await probeSoc(s.elm327);
  assert.ok(results.every((r) => !r.ok && r.reason === 'silent'));
  assert.equal(failureKind(results), 'no-answer');
});

test('受信相手の指定を知らないアダプターでも、自動の受信設定で読む', async () => {
  const s = session({ car: CAR_2026, quirks: { noCra: true } });
  await s.elm327.init();
  s.fake.received.length = 0;
  const r = await s.elm327.readSoc(SOC_METHODS[0]);
  assert.equal(r.ok, true);
  assert.deepEqual(s.fake.received, ['ATSP7', 'ATCP18', 'ATSHDA62E0', 'ATCRA18DAE062', 'ATAR', '22F45B']);
});

test('リセットに応答しないアダプターでも、続きの命令に応答すれば使う', async () => {
  const s = session({ car: CAR_2026, quirks: { noReset: true } });
  await s.elm327.init();
  assert.equal(s.elm327.version, '');
  const r = await s.elm327.readSoc(SOC_METHODS[0]);
  assert.equal(r.ok, true);
});

test('アダプターが何も返さないときは、分かる文面のエラーにする', async () => {
  const s = session({ quirks: { silent: true } });
  await assert.rejects(() => s.elm327.init(), (err) => err instanceof ObdError && /応答がありません/.test(err.message));
  // 失敗のあとも、次の命令を受け付けられる状態に戻っている
  assert.equal(s.elm327.waiting, null);
  // 応答しない相手に、後始末の命令を送って待たせない
  const sent = s.fake.received.length;
  await s.elm327.restore();
  assert.equal(s.fake.received.length, sent);
});

test('読み出し以外の要求は送らない', async () => {
  const s = session({ car: CAR_2026 });
  await s.elm327.init();
  s.fake.received.length = 0;
  for (const bad of ['2EF45B00', '3101FF00', '1003', '14FFFFFF', '0400', 'ATZ', '22F4']) {
    await assert.rejects(() => s.elm327.request(bad), /読み出し以外/);
  }
  assert.deepEqual(s.fake.received, []);
});

test('進み具合を候補ごとに知らせる', async () => {
  const s = session({ car: CAR_2026 });
  await s.elm327.init();
  const seen = [];
  await probeSoc(s.elm327, SOC_METHODS.slice(0, 3), (i, n) => seen.push(`${i + 1}/${n}`));
  assert.deepEqual(seen, ['1/3', '2/3', '3/3']);
});

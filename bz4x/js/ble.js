// Web Bluetooth で BLE（Bluetooth Low Energy）の OBD アダプターにつなぎ、obd.js に渡す transport を作る。
//
// iPhone の Safari には Web Bluetooth がないので、iPhone では Web Bluetooth に対応したブラウザアプリ
// （Bluefy など）で開いたときだけ使える。Android とパソコンでは Chrome で使える。

import { ObdError } from './obd.js';

const full = (short) => `0000${short}-0000-1000-8000-00805f9b34fb`;

/**
 * OBD アダプターが使う「シリアル通信の代わり」のサービス。製品によって違うので、よく使われるものを並べる。
 * notify は車からの応答が届く側、write は命令を書き込む側。
 */
const UART_PROFILES = [
  { service: full('fff0'), notify: full('fff1'), write: full('fff2') }, // 安価な ELM327 の多く
  { service: full('ffe0'), notify: full('ffe1'), write: full('ffe1') }, // HM-10 系のモジュール
  { service: full('18f0'), notify: full('2af0'), write: full('2af1') }, // vLinker など
  {
    service: 'e7810a71-73ae-499d-8c15-faa9aef0c3f2', // Vgate iCar Pro など
    notify: 'bef8d6c9-9c21-4c9e-b632-bd58c1009f9f',
    write: 'bef8d6c9-9c21-4c9e-b632-bd58c1009f9f',
  },
  {
    service: '6e400001-b5a3-f393-e0a9-e50e24dcca9e', // Nordic UART
    notify: '6e400003-b5a3-f393-e0a9-e50e24dcca9e',
    write: '6e400002-b5a3-f393-e0a9-e50e24dcca9e',
  },
  {
    service: '49535343-fe7d-4ae5-8fa9-9fafd205e455', // Microchip の透過 UART
    notify: '49535343-1e4d-4bd9-ba61-23c647249616',
    write: '49535343-8841-43f4-a8d4-ecbe34729bb3',
  },
];

/** BLE の 1 回の書き込みで確実に送れる長さ。 */
const CHUNK = 20;

export function bluetoothAvailable() {
  return typeof navigator !== 'undefined' && Boolean(navigator.bluetooth) && typeof navigator.bluetooth.requestDevice === 'function';
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** サービスの中から、応答を受け取る特性と命令を書き込む特性を選ぶ。 */
async function pickCharacteristics(service, profile) {
  let notify = null;
  let write = null;
  let all = [];
  try {
    if (typeof service.getCharacteristics === 'function') all = await service.getCharacteristics();
  } catch {
    all = [];
  }
  // 製品によって特性の番号が違うことがあるので、まず「何ができる特性か」で選ぶ
  for (const c of all) {
    const p = c.properties || {};
    if (!notify && (p.notify || p.indicate)) notify = c;
  }
  for (const c of all) {
    const p = c.properties || {};
    if (!(p.write || p.writeWithoutResponse)) continue;
    // 受信と送信で特性が分かれている製品では、受信用ではないほうに書き込む
    if (!write || write === notify) write = c;
  }
  // 特性の一覧が取れないブラウザでは、表の番号で直接取りにいく
  if (!notify) notify = await service.getCharacteristic(profile.notify).catch(() => null);
  if (!write) write = await service.getCharacteristic(profile.write).catch(() => null);
  return notify && write ? { notify, write } : null;
}

async function writeChunk(characteristic, bytes) {
  const p = characteristic.properties || {};
  if (p.write && typeof characteristic.writeValueWithResponse === 'function') {
    await characteristic.writeValueWithResponse(bytes);
  } else if (p.writeWithoutResponse && !p.write && typeof characteristic.writeValueWithoutResponse === 'function') {
    await characteristic.writeValueWithoutResponse(bytes);
  } else {
    await characteristic.writeValue(bytes);
  }
}

/**
 * アダプターを選ぶ画面を出して接続する。利用者の操作（ボタンを押した処理）の中から呼ぶこと。
 * 返り値は obd.js の Elm327 に渡す transport。
 */
export async function openAdapter({ log = () => {} } = {}) {
  let device;
  try {
    device = await navigator.bluetooth.requestDevice({
      acceptAllDevices: true,
      optionalServices: UART_PROFILES.map((p) => p.service),
    });
  } catch (err) {
    // 一覧を閉じた、何も選ばなかった
    if (err && (err.name === 'NotFoundError' || err.name === 'AbortError')) {
      const cancelled = new ObdError('アダプターの選択を取り消しました。');
      cancelled.cancelled = true;
      throw cancelled;
    }
    if (err && (err.name === 'SecurityError' || err.name === 'NotAllowedError')) {
      throw new ObdError('Bluetoothの利用が許可されていません。ブラウザの設定で許可してから、もう一度試してください。');
    }
    throw err;
  }
  log(`アダプター: ${device.name || '（名前なし）'}`);

  let server;
  try {
    server = await device.gatt.connect();
  } catch {
    throw new ObdError(
      'アダプターに接続できませんでした。ほかのアプリ（Car Scannerなど）がつないでいる場合は、そのアプリを閉じてから試してください。',
    );
  }

  let link = null;
  for (const profile of UART_PROFILES) {
    const service = await server.getPrimaryService(profile.service).catch(() => null);
    if (!service) continue;
    link = await pickCharacteristics(service, profile);
    if (link) {
      log(`通信方式: ${profile.service.startsWith('0000') ? profile.service.slice(4, 8) : profile.service.slice(0, 8)}`);
      break;
    }
  }
  if (!link) {
    if (device.gatt.connected) device.gatt.disconnect();
    log('対応している通信方式が、このアダプターに見つかりませんでした。');
    throw new ObdError('このアダプターの通信方式には、まだ対応していません。アダプターの製品名が分かれば、対応できるか調べられます。');
  }

  let listener = () => {};
  const onChange = (event) => {
    const view = event.target.value;
    let text = '';
    for (let i = 0; i < view.byteLength; i++) text += String.fromCharCode(view.getUint8(i));
    listener(text);
  };
  link.notify.addEventListener('characteristicvaluechanged', onChange);
  await link.notify.startNotifications();
  await sleep(300); // 通知を有効にした直後の書き込みを取りこぼすアダプターがある

  const encoder = new TextEncoder();
  return {
    name: device.name || '',
    async write(text) {
      const bytes = encoder.encode(text);
      for (let i = 0; i < bytes.length; i += CHUNK) await writeChunk(link.write, bytes.slice(i, i + CHUNK));
    },
    onData(fn) {
      listener = fn;
    },
    async close() {
      try {
        link.notify.removeEventListener('characteristicvaluechanged', onChange);
        if (device.gatt.connected) device.gatt.disconnect();
      } catch {
        /* すでに切れている */
      }
    },
  };
}

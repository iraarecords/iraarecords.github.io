// 画面の組み立て。計算そのものは model.js / profile.js にある。
import { DEFAULT_SETTINGS, simulate, elevationEffectKWh } from './model.js';
import { resample, sampleSpacing, buildProfile, viaInsertIndex } from './profile.js';
import { DemSampler, demZoom } from './dem.js';
import { UserError } from './services.js';
import { bootProvider } from './provider.js';
import { TripCharts } from './chart.js';
import { Elm327, SOC_METHODS, ObdError, probeSoc, failureKind } from './obd.js';
import { bluetoothAvailable, openAdapter } from './ble.js';

const $ = (id) => document.getElementById(id);

// ---- 保存（この端末のブラウザの中だけ） ----
const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem(`bz4x.${key}`);
      return raw === null ? fallback : JSON.parse(raw);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(`bz4x.${key}`, JSON.stringify(value));
    } catch {
      /* 保存できなくても計算は続けられる */
    }
  },
};

const MAX_VIAS = 5;
/** Google の検索で得た地点を覚えておく日数。Google の決まりで、位置は 30 日までしか保存できない。 */
const GOOGLE_PLACE_DAYS = 30;

const state = {
  places: { from: validPlace(store.get('from', null)), to: validPlace(store.get('to', null)) },
  vias: validVias(store.get('vias', [])), // 経由地。通る順に並べる
  settings: cleanSettings({ ...DEFAULT_SETTINGS, ...store.get('settings', {}) }),
  // 道路の選び方（Google マップのときだけ使う）。'' はおまかせ、'tolls' は有料道路、'highways' は高速道路を使わない
  avoid: ['tolls', 'highways'].includes(store.get('avoid', '')) ? store.get('avoid', '') : '',
  // 取得済みのルート（候補を含む）と標高。条件だけ変えたときは通信せずに計算し直す
  // { options: [{ route, described, sampling, terrain, missingShare, profile, sim }], selected, fitted }
  trip: null,
  result: null,
  busy: null, // 進行中の計算を止めるための AbortController
};

function validPlace(p) {
  if (!p || !Number.isFinite(p.lat) || !Number.isFinite(p.lon)) return null;
  if (p.source === 'google' && !(Date.now() - p.savedAt < GOOGLE_PLACE_DAYS * 86400000)) return null;
  return p;
}

function validVias(list) {
  return Array.isArray(list) ? list.map(validPlace).filter(Boolean).slice(0, MAX_VIAS) : [];
}

function cleanSettings(s) {
  const clamp = (v, lo, hi, fallback) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : fallback);
  const d = DEFAULT_SETTINGS;
  return {
    startSocPct: Math.round(clamp(s.startSocPct, 1, 100, d.startSocPct)),
    reservePct: Math.round(clamp(s.reservePct, 0, 50, d.reservePct)),
    tempC: clamp(s.tempC, -20, 45, d.tempC),
    climateOn: s.climateOn !== false,
    highwayKmh: [80, 90, 100, 110, 120].includes(Number(s.highwayKmh)) ? Number(s.highwayKmh) : d.highwayKmh,
    payloadKg: clamp(s.payloadKg, 50, 600, d.payloadKg),
    calibrationPct: clamp(s.calibrationPct, -20, 40, d.calibrationPct),
    usableKWh: clamp(s.usableKWh, 40, 80, d.usableKWh),
  };
}

// ---- 表示用の書式 ----
const int = (v) => Math.round(v).toLocaleString('ja-JP');
const km = (v) => (v >= 100 ? int(v) : (Math.round(v * 10) / 10).toLocaleString('ja-JP'));
function duration(sec) {
  const m = Math.round(sec / 60);
  if (m < 60) return `${m}分`;
  return `${Math.floor(m / 60)}時間${m % 60 ? `${m % 60}分` : ''}`;
}
const signed = (v, digits = 1) => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(digits)}`;

// ---- 地図 ----
// Google マップの API キーが保存してあれば Google マップ、なければ国土地理院の地図を使う。
// キーが受け付けられなかったときは、その回だけ元の地図に戻して、設定の欄に理由を出す。
const session = {
  get(key) {
    try {
      return sessionStorage.getItem(`bz4x.${key}`);
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      if (value === null) sessionStorage.removeItem(`bz4x.${key}`);
      else sessionStorage.setItem(`bz4x.${key}`, value);
    } catch {
      /* 覚えておけなくても動く */
    }
  },
};

const GOOGLE_KEY_SHAPE = /^[A-Za-z0-9_-]{20,120}$/;
const cleanKey = (text) => String(text || '').trim();

// 「#key=…」を付けて開いたときは、そのキーを保存して、アドレスからは消す（別の端末にキーを移すときに使う）
function importKeyFromAddress() {
  const fromUrl = /^#key=([A-Za-z0-9_-]{20,120})$/.exec(location.hash);
  if (!fromUrl) return false;
  store.set('googleKey', fromUrl[1]);
  session.set('googleRejected', null);
  history.replaceState(null, '', location.pathname + location.search);
  return true;
}
importKeyFromAddress();
// すでに開いている画面で「#key=…」付きのアドレスに移ったときは、読み込み直して地図を作り直す
window.addEventListener('hashchange', () => {
  if (importKeyFromAddress()) location.reload();
});

const googleKey = cleanKey(store.get('googleKey', ''));
const googleRejected = session.get('googleRejected') === '1';

$('map-status').textContent = '地図を読み込んでいます…';
$('map-status').hidden = false;
const provider = await bootProvider($('map'), {
  center: { lat: 36.2, lon: 138.3 },
  zoom: 6,
  googleKey: googleRejected ? '' : googleKey,
  onGoogleRejected: () => {
    session.set('googleRejected', '1');
    location.reload();
  },
});
$('map-status').hidden = true;
$('map-status').textContent = '';
const map = provider.map;
const usingGoogle = provider.name === 'google';
document.documentElement.dataset.maps = provider.name;

const coordText = (lat, lon) => `北緯${lat.toFixed(4)}度 東経${lon.toFixed(4)}度`;
const pickedPlace = (pt) => ({ lat: pt.lat, lon: pt.lon, title: '地図で選んだ地点', detail: coordText(pt.lat, pt.lon) });

map.onClick((pt) => {
  const full = state.vias.length >= MAX_VIAS;
  map.openPick(pt, 'この地点を', [
    ['出発地にする', () => setPlace('from', pickedPlace(pt), { recalc: true })],
    [full ? `経由地は${MAX_VIAS}か所まで` : '経由地にする', () => addVia(pickedPlace(pt), { keepView: true }), full],
    ['目的地にする', () => setPlace('to', pickedPlace(pt), { recalc: true })],
  ]);
});

function drawMarker(role) {
  const p = state.places[role];
  if (!p) {
    map.removePin(role);
    return;
  }
  map.setPin(role, {
    lat: p.lat,
    lon: p.lon,
    kind: role,
    text: role === 'from' ? '出' : '着',
    title: role === 'from' ? '出発地' : '目的地',
    z: role === 'to' ? 200 : 100,
    onDragEnd: (pt) => setPlace(role, pickedPlace(pt), { keepView: true, recalc: true }),
  });
}

let viaPins = 0;
function drawViaMarkers() {
  for (let i = 0; i < viaPins; i++) map.removePin(`via${i}`);
  viaPins = state.vias.length;
  state.vias.forEach((p, i) => {
    map.setPin(`via${i}`, {
      lat: p.lat,
      lon: p.lon,
      kind: 'via',
      text: String(i + 1),
      title: `経由地${i + 1}`,
      z: 150,
      onDragEnd: (pt) => {
        state.vias[i] = pickedPlace(pt);
        viasChanged({ keepView: true });
      },
      onClick: (pt) => map.openPick(pt, `経由地${i + 1}`, [['この経由地を削除', () => removeVia(i)]]),
    });
  });
}

function fitPlaces() {
  const pts = [state.places.from, ...state.vias, state.places.to].filter(Boolean);
  if (pts.length >= 2) {
    map.fit(
      pts.map((p) => [p.lat, p.lon]),
      36,
    );
  } else if (pts.length === 1) map.focus(pts[0], 12);
}

// ---- 出発地・目的地 ----
/** 計算結果が出ているか、計算の途中か。地図の上で地点を動かしたときに、続けて計算し直すかどうかの判断に使う。 */
const hasTrip = () => Boolean(state.trip || state.busy);

function setPlace(role, place, { keepView = false, recalc = false } = {}) {
  const had = hasTrip();
  state.places[role] = place;
  store.set(role, place);
  $(`${role}-input`).value = place.title;
  showNote(role, place.detail || '', 'set');
  $(`${role}-results`).hidden = true;
  drawMarker(role);
  if (!keepView) fitPlaces();
  clearTrip();
  if (recalc && had) calculate({ scroll: false, keepView });
}

// ---- 経由地 ----
function addVia(place, { keepView = false } = {}) {
  if (state.vias.length >= MAX_VIAS) {
    showNote('via', `経由地は${MAX_VIAS}か所までです。`, 'error');
    return;
  }
  state.vias.splice(viaInsertIndex(state.places.from, state.vias, state.places.to, place), 0, place);
  viasChanged({ keepView });
}

function removeVia(i) {
  state.vias.splice(i, 1);
  viasChanged({ keepView: true });
}

/** 経由地を変えたあとの後始末。結果が出ていたら、新しい経由地で続けて計算し直す。 */
function viasChanged({ keepView = false } = {}) {
  const had = hasTrip();
  store.set('vias', state.vias);
  renderVias();
  if (!keepView) fitPlaces();
  clearTrip();
  if (had && state.places.from && state.places.to) calculate({ scroll: false, keepView });
}

function renderVias() {
  const list = $('via-list');
  list.textContent = '';
  state.vias.forEach((p, i) => {
    const li = document.createElement('li');
    const num = document.createElement('span');
    num.className = 'via-num';
    num.textContent = String(i + 1);
    const text = document.createElement('span');
    text.className = 'via-text';
    const name = document.createElement('span');
    name.className = 'via-name';
    name.textContent = p.title;
    const detail = document.createElement('span');
    detail.className = 'via-detail';
    detail.textContent = p.detail || '';
    text.append(name, detail);
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'via-remove';
    del.textContent = '×';
    del.setAttribute('aria-label', `経由地${i + 1}（${p.title}）を削除`);
    del.addEventListener('click', () => removeVia(i));
    li.append(num, text, del);
    list.append(li);
  });
  const any = state.vias.length > 0;
  const full = state.vias.length >= MAX_VIAS;
  list.hidden = !any;
  $('via-title').hidden = !any;
  $('via-add').hidden = full;
  if (full) setViaForm(false);
  drawViaMarkers();
}

function setViaForm(open) {
  $('via-form').hidden = !open;
  $('via-add').setAttribute('aria-expanded', String(open));
  $('via-add').textContent = open ? '経由地の追加を閉じる' : '＋ 経由地を追加';
  $('via-input').value = '';
  $('via-results').hidden = true;
  showNote('via', open ? '場所を検索するか、地図で通りたい道の上をタップして「経由地にする」を選びます。' : '');
}
$('via-add').addEventListener('click', () => {
  const open = $('via-form').hidden;
  setViaForm(open);
  if (open) $('via-input').focus();
});

/** 検索の候補から選んだときの処理。 */
function choosePlace(role, place) {
  if (role === 'via') {
    setViaForm(false);
    addVia(place);
  } else {
    setPlace(role, place);
  }
}

function showNote(role, text, kind = '') {
  const note = $(`${role}-note`);
  note.textContent = text;
  note.className = `place-note ${kind}`.trim();
}

let searchAbort = null;
async function runSearch(role) {
  const input = $(`${role}-input`);
  const list = $(`${role}-results`);
  const q = input.value.trim();
  if (!q) {
    showNote(role, '駅名・施設名・住所のどれかを入れてください。', 'error');
    return;
  }
  if (searchAbort) searchAbort.abort();
  searchAbort = new AbortController();
  showNote(role, '探しています…');
  list.hidden = true;
  try {
    const { places: found, poiUnavailable } = await provider.searchPlaces(q, { signal: searchAbort.signal });
    list.textContent = '';
    if (!found.length) {
      showNote(
        role,
        poiUnavailable
          ? '施設名の検索が今は使えません。住所で探すか、地図をタップして選んでください。'
          : '見つかりませんでした。言い方を変えるか、地図をタップして選んでください。',
        'error',
      );
      return;
    }
    for (const p of found) {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.type = 'button';
      const t = document.createElement('span');
      t.className = 'r-title';
      t.textContent = p.title;
      const d = document.createElement('span');
      d.className = 'r-detail';
      d.textContent = p.detail;
      b.append(t, d);
      b.addEventListener('click', () => choosePlace(role, p));
      li.append(b);
      list.append(li);
    }
    list.hidden = false;
    showNote(
      role,
      poiUnavailable
        ? '施設名の検索が今は使えないため、地名と住所の候補だけを出しています。'
        : '候補から選んでください。',
    );
  } catch (e) {
    if (e.name === 'AbortError') return;
    showNote(role, e instanceof UserError ? e.message : '検索できませんでした。もう一度試してください。', 'error');
  }
}

for (const role of ['from', 'via', 'to']) {
  const input = $(`${role}-input`);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      runSearch(role);
    }
  });
  input.addEventListener('input', () => {
    // 文字を打ち直したら、前に選んだ地点は取り消す（経由地の欄は追加専用なので対象外）
    if (role !== 'via' && state.places[role]) {
      state.places[role] = null;
      store.set(role, null);
      drawMarker(role);
      clearTrip();
    }
    showNote(role, '');
    $(`${role}-results`).hidden = true;
  });
  $(`${role}-search`).addEventListener('click', () => runSearch(role));
}

$('from-here').addEventListener('click', () => {
  if (!navigator.geolocation) {
    showNote('from', 'このブラウザでは現在地を取得できません。検索か地図で選んでください。', 'error');
    return;
  }
  showNote('from', '現在地を調べています…');
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const { latitude, longitude } = pos.coords;
      setPlace('from', { lat: latitude, lon: longitude, title: '現在地', detail: coordText(latitude, longitude) });
    },
    (err) => {
      const denied = err.code === err.PERMISSION_DENIED;
      showNote(
        'from',
        denied
          ? '位置情報の利用が許可されていません。ブラウザの設定で許可するか、検索か地図で選んでください。'
          : '現在地を取得できませんでした。検索か地図で選んでください。',
        'error',
      );
    },
    { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 },
  );
});

// ---- 今の残量 ----
function setSoc(value, { fromInput = false } = {}) {
  const v = Math.min(100, Math.max(1, Math.round(Number(value) || 0)));
  state.settings.startSocPct = v;
  if (!fromInput) $('soc').value = v;
  $('soc-range').value = v;
  store.set('settings', state.settings);
  recompute();
}
$('soc-minus').addEventListener('click', () => setSoc(state.settings.startSocPct - 1));
$('soc-plus').addEventListener('click', () => setSoc(state.settings.startSocPct + 1));
$('soc-range').addEventListener('input', (e) => setSoc(e.target.value));
$('soc').addEventListener('input', (e) => {
  if (e.target.value !== '') setSoc(e.target.value, { fromInput: true });
});
$('soc').addEventListener('blur', () => setSoc(state.settings.startSocPct));

// ---- OBD アダプターから残量を読む（お試し） ----
// 最初の 1 回は読み取り方の候補をすべて試し、メーターと同じ値を返すものを選んでもらう。
// 選んだ読み取り方はこの端末に覚えておき、次からはそれだけを読む。
const obd = {
  busy: false,
  methodId: store.get('obdMethod', null),
  log: [],
};

const OBD_FAILURES = {
  'car-off':
    'アダプターにはつながりましたが、車と通信できませんでした。車の電源を入れて（READY が点いた状態）、もう一度試してください。',
  'no-answer':
    'アダプターと車にはつながりましたが、残量の値は返ってきませんでした。下の「通信の記録」が、原因を調べる手がかりになります。',
  adapter:
    'このアダプターは、残量を読むのに必要な命令に対応していないようです。下の「通信の記録」が、原因を調べる手がかりになります。',
};

function obdLog(line) {
  obd.log.push(line);
  $('obd-log').textContent = obd.log.join('\n');
}

const clock = () => new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' });
const onePlace = (v) => (Math.round(v * 10) / 10).toFixed(1);

/** 読み取った値を「今の残量」に入れる。 */
function applyObdSoc(result) {
  const pct = Math.round(result.valuePct);
  setSoc(pct);
  const odd = pct < 1 || pct > 100 ? '読み取った値が 1〜100% の外だったので、範囲内に直しています。' : '';
  showNote('obd', `OBDから${state.settings.startSocPct}%を読み取りました（${clock()}）。${odd}`, 'set');
  $('obd-lead').textContent = '';
  $('obd-list').hidden = true;
  $('obd-retest').hidden = false;
  $('obd-panel').hidden = false;
}

/** 候補を試した結果を並べて、メーターと同じ値を選んでもらう。 */
function showObdChoices(results) {
  const answered = results.filter((r) => r.ok);
  const list = $('obd-list');
  list.textContent = '';
  $('obd-panel').hidden = false;
  $('obd-retest').hidden = true;
  if (!answered.length) {
    list.hidden = true;
    $('obd-lead').textContent = OBD_FAILURES[failureKind(results)];
    $('obd-log-box').open = true;
    showNote('obd', '残量を読み取れませんでした。', 'error');
    return;
  }
  $('obd-lead').textContent =
    '車から返ってきた値です。メーターの%と同じもの（なければいちばん近いもの）を選んでください。次からは、選んだ方法だけで読み取ります。';
  for (const r of answered) {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.type = 'button';
    const t = document.createElement('span');
    t.className = 'r-title';
    t.textContent = `${Math.round(r.valuePct)}%`;
    const d = document.createElement('span');
    d.className = 'r-detail';
    d.textContent = `${r.method.label}・元の値 ${onePlace(r.valuePct)}`;
    b.append(t, d);
    b.addEventListener('click', () => {
      obd.methodId = r.method.id;
      store.set('obdMethod', obd.methodId);
      applyObdSoc(r);
    });
    li.append(b);
    list.append(li);
  }
  list.hidden = false;
  showNote('obd', `${answered.length}つの値が返ってきました。下から選んでください。`);
}

async function readFromObd({ test = false } = {}) {
  if (obd.busy) return;
  if (!bluetoothAvailable()) {
    $('obd-help').hidden = false;
    return;
  }
  obd.busy = true;
  $('obd-read').disabled = true;
  $('obd-retest').disabled = true;
  $('obd-panel').hidden = true;
  $('obd-copied').textContent = '';
  obd.log = [];
  obdLog(`bZ4X 残量ナビ OBDの記録 ${new Date().toLocaleString('ja-JP')}`);
  let transport = null;
  let elm = null;
  try {
    showNote('obd', '一覧からアダプターを選んでください…');
    transport = await openAdapter({ log: obdLog });
    showNote('obd', 'アダプターを準備しています…');
    elm = new Elm327(transport, { log: obdLog });
    await elm.init();
    const saved = test ? null : SOC_METHODS.find((m) => m.id === obd.methodId);
    if (saved) {
      showNote('obd', '車から残量を読み取っています…');
      const result = await elm.readSoc(saved);
      if (result.ok) {
        applyObdSoc(result);
        return;
      }
      obdLog('前に選んだ読み取り方では値が返らなかったので、すべての読み取り方を試します。');
    }
    const results = await probeSoc(elm, SOC_METHODS, (i, n) => showNote('obd', `車に問い合わせています（${i + 1}／${n}）…`));
    for (const r of results) {
      obdLog(`［${r.method.id}］${r.ok ? `${onePlace(r.valuePct)}%` : `読めず（${r.reason}）`}`);
    }
    showObdChoices(results);
  } catch (err) {
    if (err instanceof ObdError && err.cancelled) {
      showNote('obd', '');
    } else {
      if (!(err instanceof ObdError)) {
        console.error(err);
        obdLog(`エラー: ${err && err.message ? err.message : err}`);
      }
      showNote(
        'obd',
        err instanceof ObdError ? err.message : 'アダプターと通信できませんでした。アダプターを挿し直して、もう一度試してください。',
        'error',
      );
      $('obd-lead').textContent = '';
      $('obd-list').hidden = true;
      $('obd-panel').hidden = obd.log.length < 2;
    }
  } finally {
    if (elm) await elm.restore();
    if (transport) await transport.close();
    obd.busy = false;
    $('obd-read').disabled = false;
    $('obd-retest').disabled = false;
  }
}
$('obd-read').addEventListener('click', () => readFromObd());
$('obd-retest').addEventListener('click', () => readFromObd({ test: true }));

$('obd-copy').addEventListener('click', async () => {
  const text = obd.log.join('\n');
  let done = false;
  try {
    await navigator.clipboard.writeText(text);
    done = true;
  } catch {
    // クリップボードを直接使えないブラウザでは、記録の文字を選んだ状態にして、手でコピーできるようにする
    const range = document.createRange();
    range.selectNodeContents($('obd-log'));
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }
  $('obd-copied').textContent = done ? 'コピーしました' : '記録を選んだ状態にしました。長押しでコピーできます';
});

// ---- 計算の条件 ----
const settingFields = {
  'set-temp': ['tempC', Number],
  'set-climate': ['climateOn', (v) => v === 'on'],
  'set-highway': ['highwayKmh', Number],
  'set-payload': ['payloadKg', Number],
  'set-reserve': ['reservePct', Number],
  'set-calibration': ['calibrationPct', Number],
  'set-usable': ['usableKWh', Number],
};
function fillSettings() {
  const s = state.settings;
  $('soc').value = s.startSocPct;
  $('soc-range').value = s.startSocPct;
  $('set-temp').value = s.tempC;
  $('set-climate').value = s.climateOn ? 'on' : 'off';
  $('set-highway').value = String(s.highwayKmh);
  $('set-payload').value = s.payloadKg;
  $('set-reserve').value = s.reservePct;
  $('set-calibration').value = s.calibrationPct;
  $('set-usable').value = s.usableKWh;
}
for (const [id, [key, parse]] of Object.entries(settingFields)) {
  $(id).addEventListener('change', (e) => {
    if (e.target.value === '') {
      fillSettings();
      return;
    }
    state.settings = cleanSettings({ ...state.settings, [key]: parse(e.target.value) });
    store.set('settings', state.settings);
    fillSettings();
    recompute();
  });
}
$('set-reset').addEventListener('click', () => {
  state.settings = cleanSettings({ ...DEFAULT_SETTINGS, startSocPct: state.settings.startSocPct });
  store.set('settings', state.settings);
  fillSettings();
  recompute();
});

// ---- 道路の選び方（Google マップのときだけ） ----
$('avoid-box').hidden = !usingGoogle;
$('avoid').value = state.avoid;
$('avoid').addEventListener('change', (e) => {
  const had = hasTrip();
  state.avoid = ['tolls', 'highways'].includes(e.target.value) ? e.target.value : '';
  store.set('avoid', state.avoid);
  clearTrip();
  if (had && state.places.from && state.places.to) calculate({ scroll: false });
});

// ---- Google マップの APIキー ----
// キーはこの端末のブラウザの中だけに保存する。保存や削除のあとは、ページを読み込み直して地図を作り直す。
{
  const tail = googleKey ? `（キーの末尾 ${googleKey.slice(-4)}）` : '';
  const note = (text, kind = '') => {
    $('maps-note').textContent = text;
    $('maps-note').className = `place-note ${kind}`.trim();
  };
  $('maps-tag').hidden = !usingGoogle;
  $('maps-clear').hidden = !googleKey;
  $('credits-free').hidden = usingGoogle;
  $('credits-google').hidden = !usingGoogle;
  if (usingGoogle) {
    note(`Googleマップで表示しています${tail}。`, 'set');
  } else if (googleKey && googleRejected) {
    note(
      `保存してあるキー${tail}では Googleマップを表示できなかったので、元の地図に戻しています。キーを最後まで正しく貼り付けたか、キーの設定の「ウェブサイト」に ${location.origin} が入っているか、「Maps JavaScript API」が使えるようになっているか、お支払い情報の登録が済んでいるかを確かめてください。`,
      'error',
    );
    $('maps-retry').hidden = false;
    $('maps').open = true;
  } else if (googleKey && provider.problem) {
    note(
      `Googleマップを読み込めなかったので、今回は元の地図で表示しています${tail}。電波の状態を確かめて、もう一度試してください。`,
      'error',
    );
    $('maps-retry').hidden = false;
  }

  const restart = () => {
    session.set('googleRejected', null);
    location.reload();
  };
  $('maps-save').addEventListener('click', () => {
    const key = cleanKey($('maps-key').value);
    if (!GOOGLE_KEY_SHAPE.test(key)) {
      note('キーの形が正しくないようです。AIza で始まる文字列を、前後に空白や改行を入れずに貼り付けてください。', 'error');
      $('maps-key').focus();
      return;
    }
    store.set('googleKey', key);
    if (cleanKey(store.get('googleKey', '')) !== key) {
      note('このブラウザではキーを保存できませんでした。プライベートブラウズを使っているときは、通常の画面で開いてください。', 'error');
      return;
    }
    restart();
  });
  $('maps-key').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      $('maps-save').click();
    }
  });
  $('maps-retry').addEventListener('click', restart);
  $('maps-clear').addEventListener('click', () => {
    store.set('googleKey', '');
    restart();
  });
}

// ---- 計算 ----
const sampler = new DemSampler();
const charts = new TripCharts($('charts'), (i) => {
  const p = state.result && state.result.profile;
  map.setHover(i === null || !p ? null : { lat: p.lat[i], lon: p.lon[i] });
});

// 地図の上で地点を動かして計算し直すときは、入力欄が画面の外にあることが多いので、地図の上にも状況を出す
let statusOnMap = false;

function setStatus(text, { error = false, progress = null } = {}) {
  const box = $('status');
  box.hidden = !text;
  box.className = `status${error ? ' error' : ''}`;
  $('status-text').textContent = text || '';
  const badge = $('map-status');
  badge.hidden = !(text && statusOnMap);
  badge.className = `map-status${error ? ' error' : ''}`;
  badge.textContent = text || '';
  $('progress').hidden = progress === null;
  if (progress !== null) $('progress-fill').style.width = `${Math.round(progress * 100)}%`;
}

function clearTrip() {
  if (state.busy) state.busy.abort();
  state.trip = null;
  state.result = null;
  map.clearRoute();
  $('result').hidden = true;
  $('empty').hidden = false;
  setStatus('');
}

$('trip').addEventListener('submit', (e) => {
  e.preventDefault();
  calculate();
});

/**
 * ルートと標高を取得して計算する。
 * scroll: 終わったら結果の位置まで画面を動かす。keepView: 地図の表示範囲を今のままにする。
 */
async function calculate({ scroll = true, keepView = false } = {}) {
  statusOnMap = !scroll;
  const { from, to } = state.places;
  if (!from || !to) {
    const missing = !from ? 'from' : 'to';
    setStatus(`${!from ? '出発地' : '目的地'}を選んでください。検索して候補から選ぶか、地図をタップします。`, { error: true });
    $(`${missing}-input`).focus();
    return;
  }
  if (state.busy) state.busy.abort();
  const busy = new AbortController();
  state.busy = busy;
  $('go').disabled = true;
  try {
    if (!state.trip) {
      setStatus('ルートを探しています…');
      const routes = await provider.fetchRoutes([from, ...state.vias, to], { signal: busy.signal, avoid: state.avoid });
      const options = [];
      for (let k = 0; k < routes.length; k++) {
        const label =
          routes.length > 1
            ? `標高データを読み込んでいます（ルート${k + 1}／${routes.length}）…`
            : '標高データを読み込んでいます…';
        try {
          options.push(
            await prepareRoute(routes[k], busy.signal, (share) =>
              setStatus(label, { progress: (k + share) / routes.length }),
            ),
          );
        } catch (err) {
          // 候補のルートの読み込みに失敗しても、1本目が出せるなら続ける
          if (err.name === 'AbortError' || !options.length) throw err;
        }
        if (busy.signal.aborted) return;
      }
      state.trip = { options, selected: 0, fitted: keepView };
    }
    setStatus('');
    recompute();
    if (scroll) {
      $('result').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
    }
  } catch (err) {
    if (err.name === 'AbortError') return;
    console.error(err);
    setStatus(
      err instanceof UserError ? err.message : '計算できませんでした。電波の状態を確かめて、もう一度試してください。',
      { error: true },
    );
  } finally {
    if (state.busy === busy) {
      state.busy = null;
      $('go').disabled = false;
    }
  }
}

/** ルート 1 本について、道路の種類と、道のりに沿った地表の標高を用意する。 */
async function prepareRoute(route, signal, onProgress) {
  const { described } = route;
  const sampling = resample(described.coords, sampleSpacing(route.distance));
  onProgress(0);
  const dem = await sampler.sample(sampling.lat, sampling.lon, demZoom(route.distance), {
    signal,
    onProgress: (done, total) => onProgress(done / total),
  });
  return { route, described, sampling, terrain: dem.elevation, missingShare: dem.missing / sampling.lat.length };
}

function recompute() {
  const t = state.trip;
  if (!t) return;
  for (const o of t.options) {
    // 道路の種類と標高の組み立ては、高速道路での速度を変えたときだけやり直す
    if (!o.profile || o.profileKmh !== state.settings.highwayKmh) {
      o.profile = buildProfile(o.route, o.described, o.sampling, o.terrain, state.settings.highwayKmh);
      o.profileKmh = state.settings.highwayKmh;
    }
    o.sim = simulate(o.profile, state.settings);
  }
  const option = t.options[t.selected];
  const elevKWh = elevationEffectKWh(option.profile, state.settings);
  state.result = { option, profile: option.profile, sim: option.sim, elevKWh };
  renderResult();
}

/** 候補のルートを切り替える。標高は読み込み済みなので、通信はしない。 */
function selectOption(i) {
  const t = state.trip;
  if (!t || i === t.selected || !t.options[i]) return;
  t.selected = i;
  map.setHover(null);
  recompute();
}

function renderRoutes() {
  const t = state.trip;
  const box = $('route-options');
  const many = t.options.length > 1;
  const focused = box.contains(document.activeElement) ? Array.from(box.children).indexOf(document.activeElement) : -1;
  $('routes-title').textContent = many ? 'ルートの候補' : 'ルート';
  box.hidden = !many;
  box.textContent = '';
  const span = (cls, text) => {
    const el = document.createElement('span');
    el.className = cls;
    el.textContent = text;
    return el;
  };
  if (many) {
    t.options.forEach((o, i) => {
      const tt = o.sim.totals;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'route-option';
      b.setAttribute('aria-pressed', String(i === t.selected));
      b.append(
        span('ro-name', `ルート${i + 1}`),
        span('ro-soc', tt.emptyAtKm !== null ? '電池が足りません' : `到着 ${Math.floor(tt.arrivalSocPct)}%`),
        span('ro-meta', `${km(tt.distanceKm)} km・${duration(o.route.duration)}`),
      );
      if (o.route.roads.length) b.append(span('ro-roads', o.route.roads.join('・')));
      b.addEventListener('click', () => selectOption(i));
      box.append(b);
    });
    if (focused >= 0 && box.children[focused]) box.children[focused].focus();
  }
  const notes = [];
  const { roads } = t.options[t.selected].route;
  if (!many && roads.length) notes.push(`主な道路：${roads.join('、')}`);
  if (state.vias.length) notes.push(`経由地${state.vias.length}か所を通るルートです。`);
  const roadsBox = $('route-roads');
  roadsBox.textContent = '';
  for (const text of notes) roadsBox.append(span('route-note', text));
}

function renderResult() {
  const { option, profile, sim, elevKWh } = state.result;
  const t = sim.totals;
  const s = state.settings;
  const n = profile.dist.length;
  const arrival = Math.floor(t.arrivalSocPct);
  const usablePerPct = s.usableKWh / 100;

  // 判定
  let stateName = 'good';
  let icon = '✓';
  let label = '到着できます';
  let detail = '';
  if (t.emptyAtKm !== null) {
    stateName = 'crit';
    icon = '×';
    label = '電池が足りません';
    const short = Math.ceil(-t.minSocPct);
    detail =
      t.arrivalSocPct <= 0
        ? `出発地から約${km(t.emptyAtKm)}kmの地点で残量が0%になります。到着するには、途中であと${Math.ceil(-t.arrivalSocPct)}%分（約${(Math.ceil(-t.arrivalSocPct) * usablePerPct).toFixed(0)}kWh）以上の充電が必要です。`
        : `約${km(t.emptyAtKm)}kmの地点でいったん残量が0%を下回ります（最大${short}%分の不足）。その手前で充電が必要です。`;
  } else if (t.reserveAtKm !== null) {
    stateName = 'warn';
    icon = '!';
    if (t.arrivalSocPct < s.reservePct) {
      label = '到着できますが、余裕がありません';
      detail = `約${km(t.reserveAtKm)}kmの地点から、残したい残量の${s.reservePct}%を下回ります。途中で充電しておくと安心です。`;
    } else {
      label = '到着できますが、途中で余裕がなくなります';
      detail = `約${km(t.minSocAtKm)}kmの地点で残量が${Math.floor(t.minSocPct)}%まで下がります。その先の下りで回復します。`;
    }
  }
  const result = $('result');
  result.dataset.state = stateName;
  $('verdict-icon').textContent = icon;
  $('verdict-label').textContent = label;
  $('verdict-detail').textContent = detail;
  $('hero-value').textContent = arrival < 0 ? `−${Math.abs(arrival)}` : String(arrival);

  // 電池のゲージ
  const left = Math.min(100, Math.max(0, t.arrivalSocPct));
  $('meter-fill').style.width = `${left}%`;
  $('meter-used').style.width = `${Math.max(left, s.startSocPct)}%`;
  $('meter-reserve').style.left = `${s.reservePct}%`;
  $('meter-reserve').hidden = s.reservePct <= 0;
  const change = t.arrivalSocPct - s.startSocPct;
  $('meter-legend').textContent =
    change <= 0
      ? `出発時${s.startSocPct}%から${Math.ceil(-change)}%分を使います。${s.reservePct > 0 ? `縦線は残したい残量（${s.reservePct}%）。` : ''}`
      : `下りの回生で、出発時${s.startSocPct}%から${Math.floor(change)}%分増えます。`;
  $('meter').setAttribute('aria-label', `出発時${s.startSocPct}%、到着時${arrival}%`);

  // 数値
  let top = 0;
  for (let i = 1; i < n; i++) if (profile.elev[i] > profile.elev[top]) top = i;
  const stats = [
    ['道のり', `${km(t.distanceKm)} km`],
    ['かかる時間の目安', duration(option.route.duration), usingGoogle ? '今の道路の混み具合を含む' : '信号待ちや渋滞を除く'],
    ['使う電力量', `${t.usedKWh.toFixed(1)} kWh`],
    [
      '平均の電費',
      t.usedKWh > 0.05 ? `${t.kmPerKWh.toFixed(1)} km/kWh` : '回生で増加',
      t.usedKWh > 0.05 ? `${int(t.whPerKm)} Wh/km` : '',
    ],
    ['登り / 下りの合計', `${int(t.ascentM)} m / ${int(t.descentM)} m`, `最高地点 ${int(profile.elev[top])} m`],
    [
      '標高差の影響',
      `${signed(elevKWh)} kWh`,
      Math.abs(elevKWh) >= 0.35 ? `残量にして約${Math.abs((elevKWh / s.usableKWh) * 100).toFixed(0)}%分の${elevKWh > 0 ? '増加' : '節約'}` : '平らな道とほぼ同じ',
    ],
  ];
  renderRoutes();
  const dl = $('stats');
  dl.textContent = '';
  for (const [name, value, sub] of stats) {
    const wrap = document.createElement('div');
    const dt = document.createElement('dt');
    dt.textContent = name;
    const dd = document.createElement('dd');
    dd.textContent = value;
    if (sub) {
      const small = document.createElement('small');
      small.textContent = sub;
      dd.append(small);
    }
    wrap.append(dt, dd);
    dl.append(wrap);
  }

  // グラフと表
  const distKm = Array.from(profile.dist, (d) => d / 1000);
  $('empty').hidden = true;
  result.hidden = false;
  charts.render({ distKm, soc: sim.socPct, elev: profile.elev, reservePct: s.reservePct, minIndex: t.minSocIndex });
  const body = $('table-body');
  body.textContent = '';
  const rows = 12;
  for (let r = 0; r <= rows; r++) {
    const i = Math.round(((n - 1) * r) / rows);
    const tr = document.createElement('tr');
    for (const text of [`${km(distKm[i])} km`, `${int(profile.elev[i])} m`, `${Math.floor(sim.socPct[i])}%`]) {
      const td = document.createElement('td');
      td.textContent = text;
      tr.append(td);
    }
    body.append(tr);
  }

  // 道案内アプリへの受け渡し
  // Apple は「Unified Maps URLs」（iOS 18.4 以降の書式）、Google は Maps URLs。どちらも経由地を渡せる
  const { from, to } = state.places;
  const pt = (p) => `${p.lat.toFixed(6)},${p.lon.toFixed(6)}`;
  const appleVias = state.vias.map((v) => `&waypoint=${pt(v)}`).join('');
  const googleVias = state.vias.length ? `&waypoints=${state.vias.map(pt).join('%7C')}` : '';
  $('nav-apple').href = `https://maps.apple.com/directions?source=${pt(from)}&destination=${pt(to)}${appleVias}&mode=driving`;
  $('nav-google').href = `https://www.google.com/maps/dir/?api=1&origin=${pt(from)}&destination=${pt(to)}${googleVias}&travelmode=driving`;

  const notes = [];
  if (option.missingShare > 0.05) notes.push('標高データがない区間（海上や国外）は、平らな道として計算しています。');
  if (s.tempC <= 0) notes.push('氷点下では電池そのものの性能も下がるため、実際の減りはこの計算より多くなることがあります。');
  $('result-notes').textContent = notes.join(' ');

  drawRoute(profile, sim, t);
}

/** 地図にルートを描く。残したい残量を下回る区間と、電池切れより先の区間は色を変える。 */
function drawRoute(profile, sim, t) {
  map.clearRoute();
  const trip = state.trip;
  const bounds = [];
  // 選んでいない候補は灰色で下に描く。線か札をタップすると、そのルートに切り替わる
  trip.options.forEach((o, i) => {
    if (i === trip.selected) return;
    const line = [];
    for (let k = 0; k < o.sampling.lat.length; k++) line.push([o.sampling.lat[k], o.sampling.lon[k]]);
    bounds.push(...line);
    map.addLine(line, { color: '#ffffff', weight: 8, opacity: 0.9 });
    map.addLine(line, { color: '#7d8894', weight: 4 });
    // 細い線はタップしにくいので、見えない太い線で受ける。選択中のルートと重なる区間は外す
    // （重なる区間のタップは、経由地を足すための地図のタップとして扱いたい）
    const apart = apartRuns(o, trip.options[trip.selected], trip.selected);
    for (const [a, b] of apart.runs) map.addHitLine(line.slice(a, b + 1), () => selectOption(i));
    const [lat, lon] = line[apart.labelAt];
    map.addFlag({ lat, lon }, `ルート${i + 1}`, { onClick: () => selectOption(i) });
  });
  const n = profile.dist.length;
  const reserveM = t.reserveAtKm === null ? Infinity : t.reserveAtKm * 1000;
  const emptyM = t.emptyAtKm === null ? Infinity : t.emptyAtKm * 1000;
  const parts = { ok: [], low: [], out: [] };
  for (let i = 0; i < n; i++) {
    const ll = [profile.lat[i], profile.lon[i]];
    const d = profile.dist[i];
    if (d <= reserveM) parts.ok.push(ll);
    if (d >= reserveM && d <= emptyM) parts.low.push(ll);
    if (d >= emptyM) parts.out.push(ll);
  }
  const all = [];
  for (let i = 0; i < n; i++) all.push([profile.lat[i], profile.lon[i]]);
  map.addLine(all, { color: '#ffffff', weight: 9, opacity: 0.9 });
  if (parts.ok.length > 1) map.addLine(parts.ok, { color: '#257de0', weight: 5 });
  if (parts.low.length > 1) map.addLine(parts.low, { color: '#e89a00', weight: 5 });
  if (parts.out.length > 1) map.addLine(parts.out, { color: '#dc3c3d', weight: 5, dotted: true });
  const flagAt = (m, text) => {
    let i = 0;
    while (i < n - 1 && profile.dist[i] < m) i++;
    map.addFlag({ lat: profile.lat[i], lon: profile.lon[i] }, text);
  };
  if (Number.isFinite(emptyM)) flagAt(emptyM, 'ここで0%');
  else if (Number.isFinite(reserveM)) flagAt(reserveM, `ここから${state.settings.reservePct}%未満`);
  // 地図の表示範囲を合わせるのは最初の1回だけ。条件を変えるたびに動かすと、拡大して見ていた場所を見失う
  if (!trip.fitted) {
    map.fit(bounds.concat(all), 28);
    trip.fitted = true;
  }
}

/**
 * 候補のルート o のうち、選択中のルートと重なっていない区間を求める。
 * runs は [始点, 終点] の番号の並び、labelAt は「ルート2」の札を立てる地点（いちばん長い区間の中ほど）。
 * 選択中のルートが通るマス目（約200m角）とその周りを覚えておき、そこに入らない点を「離れている」とみなす。
 */
function apartRuns(o, selected, selectedIndex) {
  o.apart = o.apart || {};
  if (o.apart[selectedIndex]) return o.apart[selectedIndex];
  const CELL = 0.002;
  const cell = (v) => Math.floor(v / CELL);
  const taken = new Set();
  const b = selected.sampling;
  for (let j = 0; j < b.lat.length; j++) {
    const y = cell(b.lat[j]);
    const x = cell(b.lon[j]);
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) taken.add(`${y + dy}:${x + dx}`);
  }
  const a = o.sampling;
  const n = a.lat.length;
  const runs = [];
  let start = -1;
  for (let i = 0; i <= n; i++) {
    const away = i < n && !taken.has(`${cell(a.lat[i])}:${cell(a.lon[i])}`);
    if (away && start < 0) start = i;
    if (!away && start >= 0) {
      runs.push([Math.max(0, start - 1), Math.min(n - 1, i)]);
      start = -1;
    }
  }
  let labelAt = Math.floor(n / 2);
  let longest = 0;
  for (const [s0, s1] of runs) {
    if (s1 - s0 > longest) {
      longest = s1 - s0;
      labelAt = Math.floor((s0 + s1) / 2);
    }
  }
  o.apart[selectedIndex] = { runs, labelAt };
  return o.apart[selectedIndex];
}

// ---- 起動 ----
fillSettings();
for (const role of ['from', 'to']) {
  const p = state.places[role];
  if (p) {
    $(`${role}-input`).value = p.title;
    showNote(role, p.detail || '', 'set');
    drawMarker(role);
  }
}
renderVias();
fitPlaces();
// 画面の向きや幅が変わったら地図の大きさを取り直す
window.addEventListener('resize', () => map.resize());

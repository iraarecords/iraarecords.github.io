// 画面の組み立て。計算そのものは model.js / profile.js にある。
import { DEFAULT_SETTINGS, simulate, elevationEffectKWh } from './model.js';
import { describeRoute, resample, sampleSpacing, buildProfile } from './profile.js';
import { DemSampler, demZoom } from './dem.js';
import { fetchRoute, searchPlaces, UserError } from './services.js';
import { TripCharts } from './chart.js';

const L = window.L;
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

const state = {
  places: { from: validPlace(store.get('from', null)), to: validPlace(store.get('to', null)) },
  settings: cleanSettings({ ...DEFAULT_SETTINGS, ...store.get('settings', {}) }),
  trip: null, // 取得済みのルートと標高。条件だけ変えたときは通信せずに計算し直す
  result: null,
  busy: null, // 進行中の計算を止めるための AbortController
};

function validPlace(p) {
  return p && Number.isFinite(p.lat) && Number.isFinite(p.lon) ? p : null;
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
const map = L.map('map', { zoomControl: true }).setView([36.2, 138.3], 6);
L.tileLayer('https://cyberjapandata.gsi.go.jp/xyz/pale/{z}/{x}/{y}.png', {
  minZoom: 5,
  maxZoom: 18,
  attribution: '<a href="https://maps.gsi.go.jp/development/ichiran.html" target="_blank" rel="noopener">国土地理院</a>',
}).addTo(map);
map.attributionControl.setPrefix(false);

const pinIcon = (kind, text) =>
  L.divIcon({ className: '', html: `<div class="pin ${kind}"><span>${text}</span></div>`, iconSize: [30, 30], iconAnchor: [4, 30] });
const flagIcon = (text) => {
  const div = document.createElement('div');
  div.className = 'flag';
  div.textContent = text;
  return L.divIcon({ className: '', html: div.outerHTML, iconSize: null, iconAnchor: [-8, 10] });
};
const markers = { from: null, to: null };
const routeLayer = L.layerGroup().addTo(map);
const hoverDot = L.circleMarker([0, 0], { radius: 7, color: '#ffffff', weight: 2, fillColor: '#17212b', fillOpacity: 1, interactive: false });

map.on('click', (e) => {
  const box = document.createElement('div');
  box.className = 'pick';
  const title = document.createElement('p');
  title.textContent = 'この地点を';
  box.append(title);
  for (const [role, label] of [['from', '出発地にする'], ['to', '目的地にする']]) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    b.addEventListener('click', () => {
      map.closePopup();
      setPlace(role, { lat: e.latlng.lat, lon: e.latlng.lng, title: '地図で選んだ地点', detail: coordText(e.latlng.lat, e.latlng.lng) });
    });
    box.append(b);
  }
  L.popup({ closeButton: false, offset: [0, -2] }).setLatLng(e.latlng).setContent(box).openOn(map);
});

const coordText = (lat, lon) => `北緯${lat.toFixed(4)}度 東経${lon.toFixed(4)}度`;

function drawMarker(role) {
  const p = state.places[role];
  if (markers[role]) {
    markers[role].remove();
    markers[role] = null;
  }
  if (!p) return;
  const m = L.marker([p.lat, p.lon], {
    icon: pinIcon(role, role === 'from' ? '出' : '着'),
    draggable: true,
    title: role === 'from' ? '出発地' : '目的地',
    zIndexOffset: role === 'to' ? 200 : 100,
  }).addTo(map);
  m.on('dragend', () => {
    const ll = m.getLatLng();
    setPlace(role, { lat: ll.lat, lon: ll.lng, title: '地図で選んだ地点', detail: coordText(ll.lat, ll.lng) }, { keepView: true });
  });
  markers[role] = m;
}

function fitPlaces() {
  const pts = ['from', 'to'].map((r) => state.places[r]).filter(Boolean).map((p) => [p.lat, p.lon]);
  if (pts.length === 2) map.fitBounds(pts, { padding: [36, 36] });
  else if (pts.length === 1) map.setView(pts[0], Math.max(map.getZoom(), 12));
}

// ---- 出発地・目的地 ----
function setPlace(role, place, { keepView = false } = {}) {
  state.places[role] = place;
  store.set(role, place);
  $(`${role}-input`).value = place.title;
  showNote(role, place.detail || '', 'set');
  $(`${role}-results`).hidden = true;
  drawMarker(role);
  if (!keepView) fitPlaces();
  clearTrip();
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
    const { places: found, poiUnavailable } = await searchPlaces(q, { signal: searchAbort.signal });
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
      b.addEventListener('click', () => setPlace(role, p));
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

for (const role of ['from', 'to']) {
  const input = $(`${role}-input`);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      runSearch(role);
    }
  });
  input.addEventListener('input', () => {
    // 文字を打ち直したら、前に選んだ地点は取り消す
    if (state.places[role]) {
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

// ---- 計算 ----
const sampler = new DemSampler();
const charts = new TripCharts($('charts'), (i) => {
  const p = state.result && state.result.profile;
  if (i === null || !p) {
    hoverDot.remove();
    return;
  }
  hoverDot.setLatLng([p.lat[i], p.lon[i]]).addTo(map);
});

function setStatus(text, { error = false, progress = null } = {}) {
  const box = $('status');
  box.hidden = !text;
  box.className = `status${error ? ' error' : ''}`;
  $('status-text').textContent = text || '';
  $('progress').hidden = progress === null;
  if (progress !== null) $('progress-fill').style.width = `${Math.round(progress * 100)}%`;
}

function clearTrip() {
  if (state.busy) state.busy.abort();
  state.trip = null;
  state.result = null;
  routeLayer.clearLayers();
  hoverDot.remove();
  $('result').hidden = true;
  $('empty').hidden = false;
  setStatus('');
}

$('trip').addEventListener('submit', async (e) => {
  e.preventDefault();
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
      const route = await fetchRoute(from, to, { signal: busy.signal });
      const described = describeRoute(route);
      const sampling = resample(described.coords, sampleSpacing(route.distance));
      setStatus('標高データを読み込んでいます…', { progress: 0 });
      const dem = await sampler.sample(sampling.lat, sampling.lon, demZoom(route.distance), {
        signal: busy.signal,
        onProgress: (done, total) => setStatus('標高データを読み込んでいます…', { progress: done / total }),
      });
      if (busy.signal.aborted) return;
      state.trip = { route, described, sampling, terrain: dem.elevation, missingShare: dem.missing / sampling.lat.length };
    }
    setStatus('');
    recompute();
    $('result').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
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
});

function recompute() {
  const t = state.trip;
  if (!t) return;
  // 道路の種類と標高の組み立ては、高速道路での速度を変えたときだけやり直す
  if (!t.profile || t.profileKmh !== state.settings.highwayKmh) {
    t.profile = buildProfile(t.route, t.described, t.sampling, t.terrain, state.settings.highwayKmh);
    t.profileKmh = state.settings.highwayKmh;
  }
  const profile = t.profile;
  const sim = simulate(profile, state.settings);
  const elevKWh = elevationEffectKWh(profile, state.settings);
  state.result = { profile, sim, elevKWh };
  renderResult();
}

function renderResult() {
  const { profile, sim, elevKWh } = state.result;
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
    ['かかる時間の目安', duration(state.trip.route.duration), '信号待ちや渋滞を除く'],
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
  const { from, to } = state.places;
  const a = `${from.lat.toFixed(6)},${from.lon.toFixed(6)}`;
  const b = `${to.lat.toFixed(6)},${to.lon.toFixed(6)}`;
  $('nav-apple').href = `https://maps.apple.com/?saddr=${a}&daddr=${b}&dirflg=d`;
  $('nav-google').href = `https://www.google.com/maps/dir/?api=1&origin=${a}&destination=${b}&travelmode=driving`;

  const notes = [];
  if (state.trip.missingShare > 0.05) notes.push('標高データがない区間（海上や国外）は、平らな道として計算しています。');
  if (s.tempC <= 0) notes.push('氷点下では電池そのものの性能も下がるため、実際の減りはこの計算より多くなることがあります。');
  $('result-notes').textContent = notes.join(' ');

  drawRoute(profile, sim, t);
}

/** 地図にルートを描く。残したい残量を下回る区間と、電池切れより先の区間は色を変える。 */
function drawRoute(profile, sim, t) {
  routeLayer.clearLayers();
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
  L.polyline(all, { color: '#ffffff', weight: 9, opacity: 0.9, interactive: false }).addTo(routeLayer);
  if (parts.ok.length > 1) L.polyline(parts.ok, { color: '#257de0', weight: 5, interactive: false }).addTo(routeLayer);
  if (parts.low.length > 1) L.polyline(parts.low, { color: '#e89a00', weight: 5, interactive: false }).addTo(routeLayer);
  if (parts.out.length > 1) {
    L.polyline(parts.out, { color: '#dc3c3d', weight: 5, dashArray: '2 9', interactive: false }).addTo(routeLayer);
  }
  const flagAt = (m, text) => {
    let i = 0;
    while (i < n - 1 && profile.dist[i] < m) i++;
    L.marker([profile.lat[i], profile.lon[i]], { icon: flagIcon(text), interactive: false, keyboard: false }).addTo(routeLayer);
  };
  if (Number.isFinite(emptyM)) flagAt(emptyM, 'ここで0%');
  else if (Number.isFinite(reserveM)) flagAt(reserveM, `ここから${state.settings.reservePct}%未満`);
  // 地図の表示範囲を合わせるのは最初の1回だけ。条件を変えるたびに動かすと、拡大して見ていた場所を見失う
  if (!state.trip.fitted) {
    map.fitBounds(all, { padding: [28, 28] });
    state.trip.fitted = true;
  }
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
fitPlaces();
// 画面の向きや幅が変わったら地図の大きさを取り直す
window.addEventListener('resize', () => map.invalidateSize());

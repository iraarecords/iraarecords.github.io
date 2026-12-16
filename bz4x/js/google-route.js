// Google マップのルート（Maps JavaScript API の Route）を、profile.js が受け取る形に直す。
// 画面や通信に依存しない計算だけを置く。
import { haversine } from './profile.js';

const EXPRESSWAY_NAME = /自動車道|高速道路|有料道路/;
const URBAN_EXPRESSWAY = /首都高|阪神高速|名古屋高速|福岡高速|北九州高速|広島高速|都市高速/;

/** 区間の平均がこれ以上なら高速道路とみなす [km/h]。一般道の制限速度は 60km/h まで。 */
export const EXPRESSWAY_AVG_KMH = 68;
/** 案内文に高速道路の名前があるときは、この平均でも高速道路とみなす（制限 70 の対面通行区間など）[km/h]。 */
const NAMED_EXPRESSWAY_AVG_KMH = 55;

// Google の座標は、値を直接持つもの（LatLngAltitude）と、関数で返すもの（LatLng）がある
const value = (owner, key) => (typeof owner[key] === 'function' ? owner[key]() : owner[key]);

/**
 * Route の description（「E17/関越自動車道 と E18/上信越自動車道」のような要約）を道路名の並びにする。
 */
export function googleRoads(description) {
  const names = [];
  const text = String(description || '').replace(/\s*経由\s*$/, '');
  for (const part of text.split(/\s+と\s+|、|\s+and\s+/)) {
    const name = part.trim();
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

/**
 * Google のルートから、折れ線の区間ごとの速度と道路の種類を取り出す。
 * 返り値は services.js の fetchRoutes と同じ形（{ distance, duration, roads, described }）。
 *
 * Google の案内の 1 手順（step）は「曲がってから次に曲がるまで」で、長さと、渋滞を除いた所要時間を持つ。
 * 道路の種類は返ってこないので、手順ごとの平均の速度と案内文から高速道路かどうかを判断する。
 */
export function describeGoogleRoute(route) {
  const coords = [];
  for (const p of route.path || []) {
    const lon = value(p, 'lng');
    const lat = value(p, 'lat');
    if (Number.isFinite(lat) && Number.isFinite(lon)) coords.push([lon, lat]);
  }
  if (coords.length < 2) throw new Error('route has no path');
  const nSeg = coords.length - 1;
  const cum = new Float64Array(nSeg + 1);
  for (let i = 0; i < nSeg; i++) {
    cum[i + 1] = cum[i] + haversine(coords[i][1], coords[i][0], coords[i + 1][1], coords[i + 1][0]);
  }
  const pathM = cum[nSeg];

  const distance = Number(route.distanceMeters) > 0 ? Number(route.distanceMeters) : pathM;
  const staticDuration = seconds(route.staticDurationMillis);
  // durationMillis は今の道路の混み具合を含む。なければ渋滞なしの時間を使う
  const duration = seconds(route.durationMillis) || staticDuration;
  const overallMs = staticDuration > 0 ? distance / staticDuration : duration > 0 ? distance / duration : 11;

  const steps = [];
  const ends = []; // 手順 k が終わる地点までの道のり [m]（手順の長さの合計）
  let total = 0;
  for (const leg of route.legs || []) {
    for (const st of leg.steps || []) {
      const d = Number(st.distanceMeters) || 0;
      if (d <= 0) continue;
      const t = seconds(st.staticDurationMillis);
      const ms = t > 0 ? d / t : overallMs;
      const kmh = ms * 3.6;
      const text = String(st.instructions || '');
      const urban = URBAN_EXPRESSWAY.test(text) && kmh >= 40;
      steps.push({
        name: text,
        ref: '',
        expressway:
          urban || kmh >= EXPRESSWAY_AVG_KMH || (kmh >= NAMED_EXPRESSWAY_AVG_KMH && EXPRESSWAY_NAME.test(text)),
        urbanExpressway: urban,
        junctionsPerKm: null,
        speedMs: ms,
      });
      total += d;
      ends.push(total);
    }
  }
  if (!steps.length) {
    steps.push({
      name: '',
      ref: '',
      expressway: overallMs * 3.6 >= EXPRESSWAY_AVG_KMH,
      urbanExpressway: false,
      junctionsPerKm: null,
      speedMs: overallMs,
    });
    ends.push(pathM);
    total = pathM;
  }

  // 手順の長さの合計と折れ線の長さはわずかにずれるので、割合で対応させる
  const scale = total > 0 ? pathM / total : 1;
  const speed = new Float64Array(nSeg);
  const stepOf = new Int32Array(nSeg);
  let k = 0;
  for (let i = 0; i < nSeg; i++) {
    const mid = (cum[i] + cum[i + 1]) / 2;
    while (k < steps.length - 1 && ends[k] * scale < mid) k++;
    stepOf[i] = k;
    speed[i] = steps[k].speedMs;
  }

  return {
    distance,
    duration,
    staticDuration,
    roads: googleRoads(route.description),
    described: { coords, speed, stepOf, steps, basis: 'average' },
  };
}

function seconds(millis) {
  const v = Number(millis);
  return Number.isFinite(v) && v > 0 ? v / 1000 : 0;
}

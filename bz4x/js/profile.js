// ルートと標高データから、電費計算に渡す「区間の並び」を作る。
// ルートは OSRM の応答（describeRoute）か、Google のルート（google-route.js）から同じ形に直して受け取る。
// ここも画面に依存しない純粋な計算だけを置く。

const EARTH_R = 6371008.8;
const RAD = Math.PI / 180;

export function haversine(lat1, lon1, lat2, lon2) {
  const dLat = (lat2 - lat1) * RAD;
  const dLon = (lon2 - lon1) * RAD;
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * 経由地を足す位置を決める。「出発地 → 経由地… → 目的地」の並びのうち、
 * 直線距離の増え方がいちばん小さいところに入れる。返り値は vias の中での位置。
 * 足した順ではなく通る順に並べるためで、行ったり来たりするルートになるのを防ぐ。
 */
export function viaInsertIndex(from, vias, to, place) {
  if (!from || !to || !vias.length) return vias.length;
  const pts = [from, ...vias, to];
  const d = (a, b) => haversine(a.lat, a.lon, b.lat, b.lon);
  let best = vias.length;
  let bestAdded = Infinity;
  for (let i = 0; i < pts.length - 1; i++) {
    const added = d(pts[i], place) + d(place, pts[i + 1]) - d(pts[i], pts[i + 1]);
    if (added < bestAdded) {
      bestAdded = added;
      best = i;
    }
  }
  return best;
}

/** ルートの主な道路名（OSRM の summary）を、重複を除いて並べる。 */
export function mainRoads(route) {
  const names = [];
  for (const leg of route.legs || []) {
    for (const name of String(leg.summary || '').split(/,\s*/)) {
      const n = name.trim();
      if (n && !names.includes(n)) names.push(n);
    }
  }
  return names;
}

/**
 * [lon, lat] の折れ線を、ほぼ一定の間隔で打ち直す。
 * seg[i] は「打ち直した区間 i の中点」が元の折れ線のどの区間にあるか。
 */
export function resample(coords, spacing) {
  const m = coords.length;
  const cum = new Float64Array(m);
  for (let i = 1; i < m; i++) {
    cum[i] = cum[i - 1] + haversine(coords[i - 1][1], coords[i - 1][0], coords[i][1], coords[i][0]);
  }
  const total = cum[m - 1];
  const n = Math.max(1, Math.round(total / spacing));
  const step = total / n;
  const lat = new Float64Array(n + 1);
  const lon = new Float64Array(n + 1);
  const dist = new Float64Array(n + 1);
  const seg = new Int32Array(n);
  let j = 0;
  for (let i = 0; i <= n; i++) {
    const target = i === n ? total : i * step;
    while (j < m - 2 && cum[j + 1] < target) j++;
    const span = cum[j + 1] - cum[j];
    const t = span > 0 ? Math.min(1, Math.max(0, (target - cum[j]) / span)) : 0;
    lon[i] = coords[j][0] + (coords[j + 1][0] - coords[j][0]) * t;
    lat[i] = coords[j][1] + (coords[j + 1][1] - coords[j][1]) * t;
    dist[i] = target;
  }
  let k = 0;
  for (let i = 0; i < n; i++) {
    const mid = (i + 0.5) * step;
    while (k < m - 2 && cum[k + 1] < mid) k++;
    seg[i] = k;
  }
  return { lat, lon, dist, seg, total, step };
}

const EXPRESSWAY_NAME = /自動車道|高速|有料道路/;
const EXPRESSWAY_REF = /^(E|C|CA)\d+[A-Z]?$/;
const URBAN_EXPRESSWAY = /首都高|阪神高速|名古屋高速|福岡高速|北九州高速|広島高速|都市高速/;

/**
 * OSRM のルートから、元の折れ線の区間ごとの速度と道路の種類を取り出す。
 * 返り値の speed は区間ごとの速度 [m/s]。basis はその速度の意味で、
 * 'limit' は「制限速度 × 0.8」（OSRM）、'average' は信号待ちなどを含む実際の平均（Google）。
 */
export function describeRoute(route) {
  const coords = route.geometry.coordinates;
  const nSeg = coords.length - 1;
  const osrmSpeed = new Float64Array(nSeg);
  const stepOf = new Int32Array(nSeg);
  const steps = [];
  let annPos = 0;
  let segPos = 0;
  for (const leg of route.legs) {
    const sp = (leg.annotation && leg.annotation.speed) || [];
    for (let k = 0; k < sp.length && annPos < nSeg; k++) osrmSpeed[annPos++] = sp[k];
    for (const st of leg.steps || []) {
      // 「到着」は長さ 0 の印。数えると、経由地のあるルートで次の区間が 1 つずつずれる
      if (st.maneuver && st.maneuver.type === 'arrive') continue;
      const km = st.distance / 1000;
      let junctions = 0;
      for (const it of st.intersections || []) {
        if (it.bearings && it.bearings.length >= 3) junctions++;
      }
      const name = st.name || '';
      const ref = st.ref || '';
      steps.push({
        name,
        ref,
        expressway:
          EXPRESSWAY_NAME.test(name) || ref.split(/[;,]\s*/).some((r) => EXPRESSWAY_REF.test(r)),
        urbanExpressway: URBAN_EXPRESSWAY.test(name),
        junctionsPerKm: km > 0.05 ? junctions / km : 0,
      });
      const len = st.geometry.coordinates.length - 1;
      for (let k = 0; k < len && segPos < nSeg; k++) stepOf[segPos++] = steps.length - 1;
    }
  }
  if (!steps.length) {
    steps.push({ name: '', ref: '', expressway: false, urbanExpressway: false, junctionsPerKm: 2 });
  }
  while (segPos < nSeg) stepOf[segPos++] = steps.length - 1;
  // 速度の注釈が足りないときは、ルート全体の平均で埋める
  const fallback = route.duration > 0 ? route.distance / route.duration : 11;
  for (let i = 0; i < nSeg; i++) if (!(osrmSpeed[i] > 0)) osrmSpeed[i] = i < annPos ? 0 : fallback;
  return { coords, speed: osrmSpeed, stepOf, steps, basis: 'limit' };
}

/**
 * 実際に走る速度の見積もり [km/h]。
 * OSRM の速度は「制限速度 × 0.8」か、制限速度が未登録の道では道路の種類ごとの既定値。
 * 高速道路は利用者が選んだ巡航速度を使い、一般道は 60km/h を上限にする。
 */
export function cruiseKmh(osrmKmh, meta, highwayKmh) {
  if (meta.urbanExpressway) return Math.min(highwayKmh, 70);
  if (osrmKmh >= 86) return highwayKmh; // 制限 110〜120、または制限未登録の高速道路
  if (osrmKmh >= 78 && osrmKmh <= 82) return highwayKmh; // 制限 100
  if (meta.expressway) return Math.min(highwayKmh, Math.max(40, osrmKmh / 0.8 + 10));
  return Math.min(60, Math.max(20, osrmKmh / 0.8));
}

export const EXPRESSWAY_MIN_KMH = 70;

/** 1km あたりの発進停止の回数。交差点が多い道ほど多い。 */
export function stopsPerKm(isExpressway, junctionsPerKm) {
  if (isExpressway) return 0.02;
  return Math.min(1, Math.max(0.1, 0.1 + 0.12 * junctionsPerKm));
}

/**
 * 実際に走る速度の見積もり [km/h]。元の速度が「信号待ちなどを含む平均」のとき（Google のルート）。
 * 高速道路は平均がほぼ制限速度なので、cruiseKmh と同じ考え方で利用者が選んだ速度に寄せる。
 * 一般道は止まっている時間のぶん平均が下がるので、走っている間の速度は平均より高く見積もる。
 */
export function cruiseFromAverage(avgKmh, meta, highwayKmh) {
  if (meta.urbanExpressway) return Math.min(highwayKmh, 70);
  if (meta.expressway) {
    if (avgKmh >= 85) return highwayKmh; // 制限 100 以上
    return Math.min(highwayKmh, Math.max(EXPRESSWAY_MIN_KMH, avgKmh + 10));
  }
  return Math.min(60, Math.max(30, avgKmh * 1.3));
}

/** 1km あたりの発進停止の回数。平均の速度が低い道ほど、止まる回数が多いとみなす。 */
export function stopsFromAverage(isExpressway, avgKmh) {
  if (isExpressway) return 0.02;
  return Math.min(1, Math.max(0.1, (48 - avgKmh) / 28));
}

/** 欠けた標高（海上など）を前後の値で埋める。全部欠けていれば 0。 */
export function fillGaps(z) {
  const n = z.length;
  const out = Float64Array.from(z);
  let last = -1;
  for (let i = 0; i < n; i++) {
    if (Number.isFinite(out[i])) {
      if (last < 0) {
        for (let k = 0; k < i; k++) out[k] = out[i];
      } else if (i - last > 1) {
        for (let k = last + 1; k < i; k++) {
          out[k] = out[last] + ((out[i] - out[last]) * (k - last)) / (i - last);
        }
      }
      last = i;
    }
  }
  if (last < 0) return out.fill(0);
  for (let k = last + 1; k < n; k++) out[k] = out[last];
  return out;
}

/**
 * 地表の標高から「道路の標高」を推定する。
 *
 * 標高データは地表の高さなので、トンネルでは山の高さが、谷にかかる橋では谷底の高さが出る。
 * 一方、地面の上を走っている区間では、道路に沿って読んだ地表の勾配は道路の勾配の上限を超えない。
 *
 * そこで「地表＝道路」とみなせる点（アンカー）をできるだけ多く選ぶ。条件は、隣り合うアンカーを
 * 結ぶ勾配が上限に収まること。選ばれなかった点はトンネル・橋・標高データの誤差とみなし、
 * 前後のアンカーを直線で結んで埋める。最後に移動平均でならす。
 *
 * 長く飛ばす区間（＝長いトンネルや橋）には、より厳しい勾配の上限を使う。実際のトンネルや橋は
 * 緩やかに造られるためで、これがないとトンネルの上の山肌を「道路」と取り違えることがある。
 *
 * gmax[i] は区間 i の勾配の上限、gstruct[i] は長いトンネル・橋の勾配の上限、
 * win[i] は地点 i のならし幅 [m]。
 */
export function roadElevation(terrain, ds, gmax, gstruct, win) {
  const z = fillGaps(terrain);
  const n = z.length;
  if (n < 3) return z;

  const TOLERANCE_M = 2; // 標高データの誤差として許す高さ
  const maxGap = Math.max(2, Math.round(MAX_STRUCTURE_M / ds));
  const longGap = Math.round(LONG_STRUCTURE_M / ds);
  // allow[i] = 出発地から地点 i までに、上限いっぱいで登れる高さ（allowLong は長い構造物用）
  const allow = new Float64Array(n);
  const allowLong = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    allow[i] = allow[i - 1] + gmax[i - 1] * ds;
    allowLong[i] = allowLong[i - 1] + gstruct[i - 1] * ds;
  }

  // count[i] = 地点 i をアンカーにしたとき、そこまでに選べるアンカーの最大数
  const count = new Int32Array(n);
  const prev = new Int32Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    count[i] = i <= maxGap ? 1 : 0; // ルートの先頭付近からなら、新しく始めてよい
    for (let j = i - 1; j >= 0 && j >= i - maxGap; j--) {
      if (count[j] <= 0 || count[j] + 1 <= count[i]) continue;
      const limit = i - j > longGap ? allowLong[i] - allowLong[j] : allow[i] - allow[j];
      if (Math.abs(z[i] - z[j]) <= limit + TOLERANCE_M) {
        count[i] = count[j] + 1;
        prev[i] = j;
      }
    }
  }
  let end = n - 1;
  for (let i = n - 1; i >= 0 && i >= n - 1 - maxGap; i--) if (count[i] > count[end]) end = i;

  const road = new Float64Array(n);
  for (let k = end; k < n; k++) road[k] = z[end];
  let i = end;
  while (prev[i] >= 0) {
    const j = prev[i];
    for (let k = j; k < i; k++) road[k] = z[j] + ((z[i] - z[j]) * (k - j)) / (i - j);
    i = j;
  }
  for (let k = 0; k < i; k++) road[k] = z[i];
  return smooth(smooth(road, ds, win), ds, win);
}

/** トンネルや橋とみなす区間の長さの上限 [m]。国内最長級の山岳トンネル（約11km）より長くとる。 */
const MAX_STRUCTURE_M = 16000;
/** これより長く飛ばす区間には、トンネル・橋用の厳しい勾配の上限を使う [m]。 */
const LONG_STRUCTURE_M = 500;

function smooth(z, ds, win) {
  const n = z.length;
  const prefix = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + z[i];
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    // 端では窓を左右対称に縮めて、出発地と目的地の標高を保つ
    const half = Math.min(Math.round(win[i] / ds / 4), i, n - 1 - i);
    out[i] = (prefix[i + half + 1] - prefix[i - half]) / (2 * half + 1);
  }
  return out;
}

/** ルートの長さに応じた、打ち直しの間隔 [m]。長いルートでも点数を抑える。 */
export function sampleSpacing(totalM) {
  return Math.min(250, Math.max(100, totalM / 4000));
}

/**
 * 電費計算に渡す区間の並びを作る。
 * route は { distance [m], duration [秒] }、described は describeRoute() などの結果、
 * sampling は resample() の結果、terrain は各地点の地表の標高。
 */
export function buildProfile(route, described, sampling, terrain, highwayKmh) {
  const n = sampling.seg.length;
  const speed = new Float64Array(n);
  const dur = new Float64Array(n);
  const stops = new Float64Array(n);
  const expressway = new Uint8Array(n);
  const gmax = new Float64Array(n);
  const gstruct = new Float64Array(n);
  const win = new Float64Array(n + 1);
  const average = described.basis === 'average';
  let rawDur = 0;
  for (let i = 0; i < n; i++) {
    const s = sampling.seg[i];
    const meta = described.steps[described.stepOf[s]];
    const sourceMs = Math.max(described.speed[s], 10 / 3.6);
    const kmh = average
      ? cruiseFromAverage(sourceMs * 3.6, meta, highwayKmh)
      : cruiseKmh(sourceMs * 3.6, meta, highwayKmh);
    const isExp = kmh >= EXPRESSWAY_MIN_KMH;
    speed[i] = kmh / 3.6;
    expressway[i] = isExp ? 1 : 0;
    stops[i] = average ? stopsFromAverage(isExp, sourceMs * 3.6) : stopsPerKm(isExp, meta.junctionsPerKm);
    gmax[i] = isExp ? 0.07 : 0.15;
    gstruct[i] = isExp ? 0.04 : 0.08;
    dur[i] = sampling.step / sourceMs;
    rawDur += dur[i];
  }
  // 区間の時間の合計を、ルート検索が出した所要時間（右左折の待ちなどを含む）に合わせる
  const scale = route.duration > 0 && rawDur > 0 ? route.duration / rawDur : 1;
  for (let i = 0; i < n; i++) dur[i] *= scale;
  for (let i = 0; i <= n; i++) {
    const near = expressway[Math.min(n - 1, i)] || expressway[Math.max(0, i - 1)];
    win[i] = near ? 800 : 300;
  }
  const elev = roadElevation(terrain, sampling.step, gmax, gstruct, win);
  return {
    dist: sampling.dist,
    elev,
    speed,
    dur,
    stopsPerKm: stops,
    expressway,
    lat: sampling.lat,
    lon: sampling.lon,
    terrain: fillGaps(terrain),
  };
}

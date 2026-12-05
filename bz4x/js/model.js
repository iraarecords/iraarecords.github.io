// bZ4X の電費モデル。画面に依存しない純粋な計算だけを置く。
// 物理式: 走行抵抗（転がり + 空気）と位置エネルギーを区間ごとに積み上げ、
// 駆動効率・回生効率を掛けて電池側のエネルギーに直す。

export const G = 9.80665;

// 「諸元表」と書いた値はトヨタ公式の主要諸元表（2026年10月版）の値。
// それ以外は推定値で、実走行と比べて「電費の補正」で合わせる前提。
export const VEHICLE = Object.freeze({
  label: 'bZ4X Z 2WD（2026年改良・18インチ）',
  curbMassKg: 1880, // 諸元表: 車両重量
  grossBatteryKWh: 74.69, // 諸元表: 総電力量
  wltcRangeKm: 746, // 諸元表: 一充電走行距離（WLTC）
  wltcAcWhPerKm: 113, // 諸元表: 交流電力量消費率（WLTC, 充電ロス込み）
  usableBatteryKWh: 69, // 欧州仕様の同じ電池の公表値（EV Database ほか）: 実際に使える容量
  cdA: 0.72, // 推定: Cd 0.27（トヨタ公表）× 前面投影面積 約2.65m²
  crr: 0.0075, // 推定: 転がり抵抗係数
  driveEff: 0.92, // 推定: 電池 → タイヤの効率
  regenEff: 0.82, // 推定: タイヤ → 電池の回生効率
  auxBaseKW: 0.25, // 推定: 電装品の常時消費
});
// 上の推定値は、WLTC（国内 92〜95 Wh/km 相当）と欧州 WLTP（121 Wh/km）の
// 公表値をおおむね再現するように置いた。実走行は試験値より悪くなりやすいので、
// 初期設定では「電費の補正」を +5% にしている。

export const DEFAULT_SETTINGS = Object.freeze({
  startSocPct: 80,
  reservePct: 10,
  tempC: 20,
  climateOn: true,
  highwayKmh: 100,
  payloadKg: 100,
  calibrationPct: 5,
  usableKWh: VEHICLE.usableBatteryKWh,
});

/** 空気密度 [kg/m³]。気温と標高で変わる。 */
export function airDensity(tempC, altitudeM = 0) {
  const sea = 1.225 * (288.15 / (273.15 + tempC));
  return sea * Math.exp(-Math.max(0, altitudeM) / 8434);
}

/** エアコン（ヒートポンプ）の平均消費電力 [kW]。定常状態のおおまかな目安。 */
export function climatePowerKW(tempC, on) {
  if (!on) return 0;
  if (tempC < 18) return Math.min(4, 0.3 + 0.11 * (20 - tempC));
  if (tempC > 24) return Math.min(2.5, 0.3 + 0.1 * (tempC - 24));
  return 0.2;
}

/** 低温時の転がり抵抗の増加（20℃を基準に 1℃ あたり 0.4%）。 */
export function rollingFactor(tempC) {
  return tempC < 20 ? 1 + 0.004 * (20 - tempC) : 1;
}

/**
 * ルートに沿って電池残量を計算する。
 *
 * profile:
 *   dist[n+1]       出発地からの水平距離 [m]
 *   elev[n+1]       道路の標高 [m]
 *   speed[n]        区間の巡航速度 [m/s]
 *   dur[n]          区間の所要時間 [s]（エアコン等の時間比例分に使う）
 *   stopsPerKm[n]   1km あたりの発進停止の回数
 */
export function simulate(profile, settings, vehicle = VEHICLE) {
  const { dist, elev, speed, dur, stopsPerKm } = profile;
  const n = speed.length;
  const mass = vehicle.curbMassKg + settings.payloadKg;
  const cal = 1 + settings.calibrationPct / 100;
  const usableJ = settings.usableKWh * 3.6e6;
  const auxW = (vehicle.auxBaseKW + climatePowerKW(settings.tempC, settings.climateOn)) * 1000;
  const crr = vehicle.crr * rollingFactor(settings.tempC);
  // 発進で使ったエネルギーのうち、停止時の回生で戻らない割合
  const stopLoss = 1 / vehicle.driveEff - vehicle.regenEff;

  const socPct = new Float64Array(n + 1);
  const usedKWh = new Float64Array(n + 1);
  let remJ = (usableJ * settings.startSocPct) / 100;
  let usedJ = 0;
  let ascentM = 0;
  let descentM = 0;
  let regenJ = 0;
  let auxJ = 0;
  let durationS = 0;
  let minSoc = settings.startSocPct;
  let minIdx = 0;
  let emptyAtM = null;
  let reserveAtM = null;
  socPct[0] = settings.startSocPct;

  for (let i = 0; i < n; i++) {
    const d = dist[i + 1] - dist[i];
    const dh = elev[i + 1] - elev[i];
    let segJ = 0;
    if (d > 0) {
      const v = speed[i];
      const rho = airDensity(settings.tempC, (elev[i] + elev[i + 1]) / 2);
      const cos = d / Math.hypot(d, dh);
      const roadJ = cal * (mass * G * crr * cos + 0.5 * rho * vehicle.cdA * v * v) * d;
      const wheelJ = roadJ + mass * G * dh;
      const battJ = wheelJ >= 0 ? wheelJ / vehicle.driveEff : wheelJ * vehicle.regenEff;
      const stopsJ = cal * stopsPerKm[i] * (d / 1000) * 0.5 * mass * v * v * stopLoss;
      const aux = auxW * dur[i];
      segJ = battJ + stopsJ + aux;
      if (battJ < 0) regenJ -= battJ;
      auxJ += aux;
      durationS += dur[i];
      if (dh > 0) ascentM += dh;
      else descentM -= dh;
    }
    const before = remJ;
    // 満充電のときは回生できないので 100% で頭打ちにする
    remJ = Math.min(usableJ, remJ - segJ);
    usedJ += before - remJ;
    socPct[i + 1] = (remJ / usableJ) * 100;
    usedKWh[i + 1] = usedJ / 3.6e6;

    if (socPct[i + 1] < minSoc) {
      minSoc = socPct[i + 1];
      minIdx = i + 1;
    }
    if (emptyAtM === null && socPct[i + 1] <= 0) {
      emptyAtM = crossing(dist[i], dist[i + 1], socPct[i], socPct[i + 1], 0);
    }
    if (reserveAtM === null && socPct[i + 1] < settings.reservePct) {
      reserveAtM = crossing(dist[i], dist[i + 1], socPct[i], socPct[i + 1], settings.reservePct);
    }
  }

  const distanceKm = n ? (dist[n] - dist[0]) / 1000 : 0;
  const netKWh = usedJ / 3.6e6;
  return {
    socPct,
    usedKWh,
    totals: {
      distanceKm,
      durationS,
      usedKWh: netKWh,
      arrivalSocPct: socPct[n],
      minSocPct: minSoc,
      minSocAtKm: (dist[minIdx] - dist[0]) / 1000,
      minSocIndex: minIdx,
      emptyAtKm: emptyAtM === null ? null : (emptyAtM - dist[0]) / 1000,
      reserveAtKm: reserveAtM === null ? null : (reserveAtM - dist[0]) / 1000,
      ascentM,
      descentM,
      regenKWh: regenJ / 3.6e6,
      auxKWh: auxJ / 3.6e6,
      whPerKm: distanceKm > 0 ? (netKWh * 1000) / distanceKm : 0,
      kmPerKWh: netKWh > 0 ? distanceKm / netKWh : Infinity,
    },
  };
}

/** 標高差がなかった場合との差（kWh）。「標高差でどれだけ余計に使うか」を示す。 */
export function elevationEffectKWh(profile, settings, vehicle = VEHICLE) {
  const flat = { ...profile, elev: new Float64Array(profile.elev.length).fill(profile.elev[0] || 0) };
  // 100% での頭打ちが比較を歪めないよう、十分低い残量から計算する
  const s = { ...settings, startSocPct: 50, usableKWh: 1e6 };
  return simulate(profile, s, vehicle).totals.usedKWh - simulate(flat, s, vehicle).totals.usedKWh;
}

function crossing(x0, x1, y0, y1, level) {
  if (y0 === y1) return x1;
  const t = (y0 - level) / (y0 - y1);
  return x0 + (x1 - x0) * Math.min(1, Math.max(0, t));
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { simulate, elevationEffectKWh, VEHICLE, DEFAULT_SETTINGS, climatePowerKW, airDensity } from '../js/model.js';

// 一定速度・一定勾配の単純なルートを作る
function straight({ km, kmh, climbM = 0, stops = 0, stepM = 100 }) {
  const n = Math.round((km * 1000) / stepM);
  const dist = new Float64Array(n + 1);
  const elev = new Float64Array(n + 1);
  const speed = new Float64Array(n).fill(kmh / 3.6);
  const dur = new Float64Array(n).fill(stepM / (kmh / 3.6));
  const stopsPerKm = new Float64Array(n).fill(stops);
  for (let i = 0; i <= n; i++) {
    dist[i] = i * stepM;
    elev[i] = (climbM * i) / n;
  }
  return { dist, elev, speed, dur, stopsPerKm };
}
// 補正なし・エアコンなしの「試験に近い」条件
const lab = { ...DEFAULT_SETTINGS, calibrationPct: 0, climateOn: false, tempC: 23, startSocPct: 90 };

test('一定速度の電費が現実的な範囲に入る', () => {
  const at = (kmh) => simulate(straight({ km: 50, kmh }), lab).totals.whPerKm;
  assert.ok(at(60) > 70 && at(60) < 100, `60km/h: ${at(60)}`);
  assert.ok(at(100) > 130 && at(100) < 165, `100km/h: ${at(100)}`);
  assert.ok(at(120) > 175 && at(120) < 220, `120km/h: ${at(120)}`);
  assert.ok(at(120) > at(100) && at(100) > at(80));
});

// 試験サイクルの各フェーズを「巡航速度と発進停止の回数」で近似したもの。
// 距離と時間は WLTC の公表値、巡航速度と停止回数は速度波形からの目安。
function cycle(phases) {
  const dist = [0];
  const speed = [];
  const dur = [];
  const stopsPerKm = [];
  for (const p of phases) {
    const n = Math.round(p.km * 10);
    for (let i = 0; i < n; i++) {
      dist.push(dist[dist.length - 1] + (p.km * 1000) / n);
      speed.push(p.kmh / 3.6);
      dur.push(p.s / n);
      stopsPerKm.push(p.stops);
    }
  }
  return {
    dist: Float64Array.from(dist),
    elev: new Float64Array(dist.length),
    speed: Float64Array.from(speed),
    dur: Float64Array.from(dur),
    stopsPerKm: Float64Array.from(stopsPerKm),
  };
}
const LOW = { km: 3.095, s: 589, kmh: 35, stops: 2.5 };
const MEDIUM = { km: 4.756, s: 433, kmh: 55, stops: 0.8 };
const HIGH = { km: 7.162, s: 455, kmh: 75, stops: 0.4 };
const EXTRA_HIGH = { km: 8.254, s: 323, kmh: 105, stops: 0.15 };

test('試験サイクルの電費が公表値から大きく外れない', () => {
  // 国内 WLTC（3フェーズ）: 使える 69kWh ÷ 746km ≒ 92.5 Wh/km
  const jp = simulate(cycle([LOW, MEDIUM, HIGH]), lab).totals.whPerKm;
  assert.ok(jp > 85 && jp < 112, `国内 WLTC: ${jp}`);
  // 欧州 WLTP（4フェーズ、同じ電池の 2WD・18インチ）: 121 Wh/km
  const eu = simulate(cycle([LOW, MEDIUM, HIGH, EXTRA_HIGH]), lab).totals.whPerKm;
  assert.ok(eu > 110 && eu < 138, `欧州 WLTP: ${eu}`);
});

test('登りは位置エネルギー分だけ余計に使う', () => {
  const flat = simulate(straight({ km: 20, kmh: 60 }), lab).totals.usedKWh;
  const up = simulate(straight({ km: 20, kmh: 60, climbM: 1000 }), lab).totals.usedKWh;
  const mass = VEHICLE.curbMassKg + lab.payloadKg;
  const expected = (mass * 9.80665 * 1000) / VEHICLE.driveEff / 3.6e6;
  assert.ok(Math.abs(up - flat - expected) < 0.15, `${up - flat} vs ${expected}`);
});

test('下りで回生するが、登りで使った分は取り戻せない', () => {
  const flat = simulate(straight({ km: 20, kmh: 60 }), lab).totals.usedKWh;
  const up = simulate(straight({ km: 20, kmh: 60, climbM: 1000 }), lab).totals.usedKWh;
  const down = simulate(straight({ km: 20, kmh: 60, climbM: -1000 }), lab).totals;
  assert.ok(down.usedKWh < 0, '急な下りでは残量が増える');
  assert.ok(down.regenKWh > 0);
  assert.ok(up - flat > flat - down.usedKWh, '登りの増分 > 下りの減分');
  assert.ok(down.arrivalSocPct > lab.startSocPct);
});

test('満充電では回生できず 100% で頭打ちになる', () => {
  const r = simulate(straight({ km: 20, kmh: 60, climbM: -1000 }), { ...lab, startSocPct: 100 });
  assert.ok(Math.max(...r.socPct) <= 100 + 1e-9);
  assert.equal(r.totals.arrivalSocPct, 100);
});

test('電池切れと目標残量を下回る地点を返す', () => {
  const r = simulate(straight({ km: 200, kmh: 100 }), { ...lab, startSocPct: 30, reservePct: 10 }).totals;
  assert.ok(r.arrivalSocPct < 0);
  assert.ok(r.emptyAtKm > 100 && r.emptyAtKm < 200, `${r.emptyAtKm}`);
  assert.ok(r.reserveAtKm > 0 && r.reserveAtKm < r.emptyAtKm);
  // 電池切れの地点 = 使える電力量 ÷ 電費
  const whPerKm = simulate(straight({ km: 50, kmh: 100 }), lab).totals.whPerKm;
  assert.ok(Math.abs(r.emptyAtKm - (0.3 * lab.usableKWh * 1000) / whPerKm) < 1.5);
  const ok = simulate(straight({ km: 50, kmh: 100 }), lab).totals;
  assert.equal(ok.emptyAtKm, null);
  assert.equal(ok.reserveAtKm, null);
});

test('寒さ・暑さ・エアコン・荷物・補正は消費を増やす', () => {
  const base = simulate(straight({ km: 50, kmh: 80 }), lab).totals.usedKWh;
  const more = (patch) => simulate(straight({ km: 50, kmh: 80 }), { ...lab, ...patch }).totals.usedKWh;
  assert.ok(more({ tempC: 0, climateOn: true }) > base * 1.1);
  assert.ok(more({ tempC: 35, climateOn: true }) > base);
  assert.ok(more({ payloadKg: 400 }) > base);
  assert.ok(Math.abs(more({ calibrationPct: 10 }) / base - 1.1) < 0.01);
  assert.ok(climatePowerKW(0, true) > climatePowerKW(10, true));
  assert.equal(climatePowerKW(0, false), 0);
  assert.ok(airDensity(0) > airDensity(30));
  assert.ok(airDensity(20, 1500) < airDensity(20, 0));
});

test('標高差の影響を取り出せる', () => {
  const p = straight({ km: 30, kmh: 60, climbM: 800 });
  const eff = elevationEffectKWh(p, lab);
  assert.ok(eff > 4 && eff < 6, `${eff}`);
  assert.ok(Math.abs(elevationEffectKWh(straight({ km: 30, kmh: 60 }), lab)) < 1e-9);
});

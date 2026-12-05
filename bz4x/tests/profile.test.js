import test from 'node:test';
import assert from 'node:assert/strict';
import {
  haversine,
  resample,
  describeRoute,
  viaInsertIndex,
  mainRoads,
  cruiseKmh,
  stopsPerKm,
  fillGaps,
  roadElevation,
  sampleSpacing,
  buildProfile,
} from '../js/profile.js';

const general = { expressway: false, urbanExpressway: false, junctionsPerKm: 3 };
const expressway = { expressway: true, urbanExpressway: false, junctionsPerKm: 0.2 };
const urban = { expressway: true, urbanExpressway: true, junctionsPerKm: 0.5 };

test('2点間の距離', () => {
  // 東京駅 → 新大阪駅 はおよそ 403km
  const d = haversine(35.6812, 139.7671, 34.7335, 135.5003);
  assert.ok(Math.abs(d / 1000 - 403) < 3, `${d}`);
});

test('折れ線を等間隔に打ち直す', () => {
  // 経度方向に約 9.1km（緯度 35度で 0.1度）
  const coords = [
    [139.0, 35.0],
    [139.04, 35.0],
    [139.1, 35.0],
  ];
  const r = resample(coords, 100);
  const n = r.seg.length;
  assert.equal(r.dist.length, n + 1);
  assert.ok(Math.abs(r.total - haversine(35, 139, 35, 139.1)) < 1);
  assert.ok(Math.abs(r.step - 100) < 1);
  assert.equal(r.lon[0], 139.0);
  assert.ok(Math.abs(r.lon[n] - 139.1) < 1e-9);
  assert.equal(r.dist[n], r.total);
  // 前半は元の区間 0、後半は区間 1
  assert.equal(r.seg[0], 0);
  assert.equal(r.seg[n - 1], 1);
  const switchAt = Array.from(r.seg).indexOf(1);
  assert.ok(Math.abs(switchAt / n - 0.4) < 0.02);
});

test('走る速度の見積もり', () => {
  assert.equal(cruiseKmh(80, expressway, 100), 100); // 制限100の高速
  assert.equal(cruiseKmh(80, expressway, 110), 110);
  assert.equal(cruiseKmh(90, general, 100), 100); // 制限未登録の高速道路
  assert.equal(cruiseKmh(88, urban, 100), 70); // 首都高など
  assert.equal(cruiseKmh(56, expressway, 100), 80); // 制限70の対面通行区間
  assert.equal(cruiseKmh(64, expressway, 100), 90); // 制限80
  assert.equal(cruiseKmh(85, general, 100), 60); // 制限未登録の国道
  assert.equal(cruiseKmh(40, general, 100), 50); // 制限50の一般道
  assert.equal(cruiseKmh(48, general, 100), 60);
  assert.equal(cruiseKmh(10, general, 100), 20);
});

test('発進停止の回数', () => {
  assert.equal(stopsPerKm(true, 5), 0.02);
  assert.equal(stopsPerKm(false, 0), 0.1);
  assert.equal(stopsPerKm(false, 100), 1);
  assert.ok(stopsPerKm(false, 5) > stopsPerKm(false, 1));
});

test('欠けた標高を埋める', () => {
  assert.deepEqual(Array.from(fillGaps([NaN, 10, NaN, NaN, 40, NaN])), [10, 10, 20, 30, 40, 40]);
  assert.deepEqual(Array.from(fillGaps([NaN, NaN])), [0, 0]);
});

const flatWin = (n, w) => new Float64Array(n).fill(w);

test('トンネル: 山の高さではなく入口と出口を結んだ高さになる', () => {
  // 100m 間隔で 10km。4km〜6km の地点に、道路の上を 400m 覆う山がある
  const n = 101;
  const terrain = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const road = 500 + i * 1; // 1% の登り
    const x = i * 100;
    const overburden = x > 4000 && x < 6000 ? 400 * Math.sin(((x - 4000) / 2000) * Math.PI) : 0;
    terrain[i] = road + overburden;
  }
  const road = roadElevation(terrain, 100, flatWin(n - 1, 0.06), flatWin(n - 1, 0.04), flatWin(n, 800));
  for (let i = 0; i < n; i++) {
    assert.ok(Math.abs(road[i] - (500 + i)) < 3, `i=${i}: ${road[i]}`);
  }
});

test('本物の峠道は、勾配が上限を少し超えていても削りすぎない', () => {
  // 13% で 2km 登って 13% で 2km 下る（上限は 12%）
  const n = 41;
  const terrain = new Float64Array(n);
  for (let i = 0; i < n; i++) terrain[i] = 100 + 13 * (i <= 20 ? i : 40 - i);
  const road = roadElevation(terrain, 100, flatWin(n - 1, 0.12), flatWin(n - 1, 0.08), flatWin(n, 300));
  const peak = Math.max(...road);
  assert.ok(peak > 100 + 260 * 0.88, `peak ${peak}`); // 本来は 360m
  assert.ok(peak <= 360.001);
});

test('緩やかな道はそのまま通す（端の標高も保つ）', () => {
  const n = 60;
  const terrain = new Float64Array(n);
  for (let i = 0; i < n; i++) terrain[i] = 200 + 3 * i; // 3%
  const road = roadElevation(terrain, 100, flatWin(n - 1, 0.12), flatWin(n - 1, 0.08), flatWin(n, 300));
  assert.equal(road[0], 200);
  assert.equal(road[n - 1], 200 + 3 * (n - 1));
  for (let i = 0; i < n; i++) assert.ok(Math.abs(road[i] - terrain[i]) < 1e-6);
});

test('標高データの細かいがたつきはならされる', () => {
  const n = 200;
  const terrain = new Float64Array(n);
  for (let i = 0; i < n; i++) terrain[i] = 300 + (i % 2 ? 6 : -6);
  const road = roadElevation(terrain, 100, flatWin(n - 1, 0.12), flatWin(n - 1, 0.08), flatWin(n, 300));
  let climb = 0;
  for (let i = 1; i < n; i++) climb += Math.max(0, road[i] - road[i - 1]);
  let rawClimb = 0;
  for (let i = 1; i < n; i++) rawClimb += Math.max(0, terrain[i] - terrain[i - 1]);
  assert.ok(climb < rawClimb * 0.15, `${climb} vs ${rawClimb}`);
});

test('打ち直しの間隔', () => {
  assert.equal(sampleSpacing(50_000), 100);
  assert.equal(sampleSpacing(600_000), 150);
  assert.equal(sampleSpacing(5_000_000), 250);
});

// OSRM の応答を小さく模したもの: 一般道 2km → 高速 6km
function fakeRoute() {
  const coords = [];
  for (let i = 0; i <= 8; i++) coords.push([139 + i * 0.011, 35]); // 約1km刻み
  const stepGeom = (a, b) => ({ coordinates: coords.slice(a, b + 1) });
  return {
    distance: 8000,
    duration: 2000 / 11.1 + 6000 / 22.2 + 30,
    geometry: { coordinates: coords },
    legs: [
      {
        annotation: { speed: [11.1, 11.1, 22.2, 22.2, 22.2, 22.2, 22.2, 22.2] },
        steps: [
          {
            name: '国道17号',
            ref: '17',
            distance: 2000,
            geometry: stepGeom(0, 2),
            intersections: [{ bearings: [0, 90, 180] }, { bearings: [0, 90, 180, 270] }, { bearings: [0, 180] }],
          },
          {
            name: '関越自動車道',
            ref: 'E17',
            distance: 6000,
            geometry: stepGeom(2, 8),
            intersections: [{ bearings: [0, 180] }],
          },
        ],
      },
    ],
  };
}

test('ルートから道路の種類と速度を取り出す', () => {
  const d = describeRoute(fakeRoute());
  assert.equal(d.osrmSpeed.length, 8);
  assert.deepEqual(Array.from(d.stepOf), [0, 0, 1, 1, 1, 1, 1, 1]);
  assert.equal(d.steps[0].expressway, false);
  assert.equal(d.steps[0].junctionsPerKm, 1);
  assert.equal(d.steps[1].expressway, true);
});

// 経由地が 1 つあるルート: 一般道 3km →（経由地）→ 高速 5km。区間ごとに「到着」の印が付く
function fakeViaRoute() {
  const coords = [];
  for (let i = 0; i <= 8; i++) coords.push([139 + i * 0.011, 35]);
  const stepGeom = (a, b) => ({ coordinates: coords.slice(a, b + 1) });
  const arrive = (i) => ({ name: '', distance: 0, maneuver: { type: 'arrive' }, geometry: { coordinates: [coords[i], coords[i]] } });
  return {
    distance: 8000,
    duration: 3000 / 11.1 + 5000 / 22.2,
    geometry: { coordinates: coords },
    legs: [
      {
        summary: '国道17号, 県道1号',
        annotation: { speed: [11.1, 11.1, 11.1] },
        steps: [
          { name: '国道17号', ref: '17', distance: 3000, maneuver: { type: 'depart' }, geometry: stepGeom(0, 3), intersections: [] },
          arrive(3),
        ],
      },
      {
        summary: '関越自動車道, 国道17号',
        annotation: { speed: [22.2, 22.2, 22.2, 22.2, 22.2] },
        steps: [
          { name: '関越自動車道', ref: 'E17', distance: 5000, maneuver: { type: 'depart' }, geometry: stepGeom(3, 8), intersections: [] },
          arrive(8),
        ],
      },
    ],
  };
}

test('経由地のあるルートでも、道路の種類が区間とずれない', () => {
  const d = describeRoute(fakeViaRoute());
  assert.equal(d.steps.length, 2);
  assert.deepEqual(Array.from(d.stepOf), [0, 0, 0, 1, 1, 1, 1, 1]);
  assert.deepEqual(Array.from(d.osrmSpeed), [11.1, 11.1, 11.1, 22.2, 22.2, 22.2, 22.2, 22.2]);
  assert.equal(d.steps[1].expressway, true);
});

test('主な道路名は重複を除いて並べる', () => {
  assert.deepEqual(mainRoads(fakeViaRoute()), ['国道17号', '県道1号', '関越自動車道']);
  assert.deepEqual(mainRoads({ legs: [{ summary: '' }] }), []);
  assert.deepEqual(mainRoads({}), []);
});

test('経由地は足した順ではなく、通る順に並ぶ', () => {
  const at = (lon) => ({ lat: 35, lon });
  const from = at(139.0);
  const to = at(140.0);
  // 1つ目はどこに置いても 0 番
  assert.equal(viaInsertIndex(from, [], to, at(139.5)), 0);
  // 目的地寄りの経由地があるところに、出発地寄りを足すと前に入る
  assert.equal(viaInsertIndex(from, [at(139.8)], to, at(139.2)), 0);
  // 出発地寄りの経由地があるところに、目的地寄りを足すと後ろに入る
  assert.equal(viaInsertIndex(from, [at(139.2)], to, at(139.8)), 1);
  // 2つの間に入る
  assert.equal(viaInsertIndex(from, [at(139.2), at(139.8)], to, at(139.5)), 1);
  // 出発地か目的地が決まっていなければ、後ろに足す
  assert.equal(viaInsertIndex(null, [at(139.8)], to, at(139.2)), 1);
});

test('電費計算に渡す区間を組み立てる', () => {
  const route = fakeRoute();
  const d = describeRoute(route);
  const s = resample(d.coords, 100);
  const terrain = new Float64Array(s.dist.length).fill(50);
  const p = buildProfile(route, d, s, terrain, 100);
  const n = p.speed.length;
  assert.equal(p.elev.length, n + 1);
  assert.ok(Math.abs(p.speed[0] * 3.6 - 50) < 0.5); // 一般道: 40 ÷ 0.8
  assert.ok(Math.abs(p.speed[n - 1] * 3.6 - 100) < 0.5); // 高速
  assert.equal(p.expressway[0], 0);
  assert.equal(p.expressway[n - 1], 1);
  const total = p.dur.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(total - route.duration) < 1e-6);
  assert.ok(p.stopsPerKm[0] > p.stopsPerKm[n - 1]);
});

test('橋: 谷底の高さではなく両岸を結んだ高さになる', () => {
  // 高さ 110m・幅 1km の谷を、ほぼ水平な高速道路が橋で渡る
  const n = 101;
  const terrain = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const x = i * 100;
    const depth = x > 4500 && x < 5500 ? 110 * Math.sin(((x - 4500) / 1000) * Math.PI) : 0;
    terrain[i] = 450 - depth;
  }
  const road = roadElevation(terrain, 100, flatWin(n - 1, 0.06), flatWin(n - 1, 0.04), flatWin(n, 800));
  for (let i = 0; i < n; i++) assert.ok(Math.abs(road[i] - 450) < 3, `i=${i}: ${road[i]}`);
});

test('トンネルと橋が続く山あいの高速道路', () => {
  // 2% で登る道路が、尾根（トンネル）→ 谷（橋）→ 尾根（トンネル）と続く。
  // 尾根は峰が2つあり、間の鞍部は道路より高い。
  const n = 201;
  const terrain = new Float64Array(n);
  const hump = (x, from, to, h) => (x > from && x < to ? h * Math.sin(((x - from) / (to - from)) * Math.PI) : 0);
  for (let i = 0; i < n; i++) {
    const x = i * 100;
    terrain[i] =
      300 + 2 * i + hump(x, 4000, 7000, 500) + hump(x, 6500, 9000, 700) - hump(x, 9500, 10200, 90) + hump(x, 10800, 12500, 300);
  }
  const road = roadElevation(terrain, 100, flatWin(n - 1, 0.06), flatWin(n - 1, 0.04), flatWin(n, 800));
  for (let i = 0; i < n; i++) {
    assert.ok(Math.abs(road[i] - (300 + 2 * i)) < 8, `i=${i}: ${road[i]} vs ${300 + 2 * i}`);
  }
});

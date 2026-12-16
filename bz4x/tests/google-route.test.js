import test from 'node:test';
import assert from 'node:assert/strict';
import { describeGoogleRoute, googleRoads, EXPRESSWAY_AVG_KMH } from '../js/google-route.js';
import { tidyAddress, googleError } from '../js/google-services.js';
import { UserError } from '../js/services.js';
import { buildProfile, resample, cruiseFromAverage, stopsFromAverage, haversine } from '../js/profile.js';

// 東へまっすぐ伸びる道。1 区間は約 1km（経度 0.011 度）。
const LAT = 36;
const STEP_DEG = 0.011;
const point = (i) => ({ lat: LAT, lng: 138 + i * STEP_DEG, altitude: 0 });
const SEG_M = haversine(LAT, 138, LAT, 138 + STEP_DEG);

/** 一般道 3km（平均 30km/h）→ 高速 10km（平均 95km/h）→ 一般道 2km（平均 24km/h）のルート。 */
function fakeGoogleRoute() {
  const path = [];
  for (let i = 0; i <= 15; i++) path.push(point(i));
  const step = (segments, kmh, instructions) => ({
    distanceMeters: segments * SEG_M,
    staticDurationMillis: ((segments * SEG_M) / (kmh / 3.6)) * 1000,
    instructions,
  });
  const legs = [
    { steps: [step(3, 30, '国道18号 を東に進む'), step(10, 95, 'E18/上信越自動車道 に入る')] },
    { steps: [step(2, 24, '出口 を 県道43号 方面に進む'), { distanceMeters: 0, staticDurationMillis: 0, instructions: '目的地は左側です' }] },
  ];
  const distanceMeters = 15 * SEG_M;
  const staticDurationMillis = legs.flatMap((l) => l.steps).reduce((sum, s) => sum + s.staticDurationMillis, 0);
  return {
    path,
    legs,
    distanceMeters,
    staticDurationMillis,
    durationMillis: staticDurationMillis * 1.2, // 渋滞で 2 割増し
    description: 'E18/上信越自動車道 と 国道18号',
    routeLabels: ['DEFAULT_ROUTE'],
  };
}

test('googleRoads: 要約を道路名の並びにする', () => {
  assert.deepEqual(googleRoads('E17/関越自動車道 と E18/上信越自動車道'), ['E17/関越自動車道', 'E18/上信越自動車道']);
  assert.deepEqual(googleRoads('国道41号 経由'), ['国道41号']);
  assert.deepEqual(googleRoads('国道1号、国道1号'), ['国道1号']);
  assert.deepEqual(googleRoads('ことぶき通り'), ['ことぶき通り']); // 名前の中の「と」では分けない
  assert.deepEqual(googleRoads(undefined), []);
});

test('describeGoogleRoute: 手順ごとの平均の速度を区間に割り当てる', () => {
  const r = describeGoogleRoute(fakeGoogleRoute());
  const d = r.described;
  assert.equal(d.basis, 'average');
  assert.equal(d.coords.length, 16);
  assert.deepEqual(d.coords[0], [138, LAT]); // [経度, 緯度] の順
  assert.equal(d.speed.length, 15);
  assert.deepEqual(Array.from(d.stepOf), [0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2]);
  assert.ok(Math.abs(d.speed[0] * 3.6 - 30) < 0.01);
  assert.ok(Math.abs(d.speed[5] * 3.6 - 95) < 0.01);
  assert.ok(Math.abs(d.speed[14] * 3.6 - 24) < 0.01);
  // 長さ 0 の手順（到着の案内）は数えない
  assert.equal(d.steps.length, 3);
  assert.deepEqual(
    d.steps.map((s) => s.expressway),
    [false, true, false],
  );
  assert.deepEqual(r.roads, ['E18/上信越自動車道', '国道18号']);
});

test('describeGoogleRoute: 道のりと所要時間（渋滞を含む時間を優先）', () => {
  const g = fakeGoogleRoute();
  const r = describeGoogleRoute(g);
  assert.ok(Math.abs(r.distance - 15 * SEG_M) < 1e-6);
  assert.ok(Math.abs(r.duration - g.durationMillis / 1000) < 1e-6);
  assert.ok(Math.abs(r.staticDuration - g.staticDurationMillis / 1000) < 1e-6);
  delete g.durationMillis;
  assert.ok(Math.abs(describeGoogleRoute(g).duration - g.staticDurationMillis / 1000) < 1e-6);
});

test('describeGoogleRoute: 座標を関数で返す形（LatLng）でも読める', () => {
  const g = fakeGoogleRoute();
  g.path = g.path.map((p) => ({ lat: () => p.lat, lng: () => p.lng }));
  const d = describeGoogleRoute(g).described;
  assert.deepEqual(d.coords[15], [138 + 15 * STEP_DEG, LAT]);
});

test('describeGoogleRoute: 高速道路の見分け方', () => {
  const g = fakeGoogleRoute();
  const set = (kmh, instructions) => {
    const s = g.legs[0].steps[1];
    s.staticDurationMillis = (s.distanceMeters / (kmh / 3.6)) * 1000;
    s.instructions = instructions;
    return describeGoogleRoute(g).described.steps[1];
  };
  assert.equal(set(EXPRESSWAY_AVG_KMH + 1, '道なりに進む').expressway, true); // 速ければ名前がなくても高速
  assert.equal(set(60, '国道18号 を進む').expressway, false); // 制限 60 の一般道
  assert.equal(set(60, 'E19/長野自動車道 に入る').expressway, true); // 名前があれば、遅めでも高速
  assert.equal(set(40, '高速道路の入口 方面に進む').expressway, false); // 入口へ向かう一般道
  const urban = set(50, '首都高速5号池袋線 に入る');
  assert.equal(urban.urbanExpressway, true);
  assert.equal(urban.expressway, true);
});

test('describeGoogleRoute: 手順がないときはルート全体の平均を使う', () => {
  const g = fakeGoogleRoute();
  g.legs = [];
  const d = describeGoogleRoute(g).described;
  assert.equal(d.steps.length, 1);
  const overall = g.distanceMeters / (g.staticDurationMillis / 1000);
  assert.ok(Array.from(d.speed).every((v) => Math.abs(v - overall) < 1e-9));
});

test('describeGoogleRoute: 線のないルートは使えない', () => {
  assert.throws(() => describeGoogleRoute({ path: [], legs: [] }));
  assert.throws(() => describeGoogleRoute({ path: [point(0)] }));
});

test('cruiseFromAverage / stopsFromAverage', () => {
  const general = { expressway: false, urbanExpressway: false };
  const expressway = { expressway: true, urbanExpressway: false };
  const urban = { expressway: true, urbanExpressway: true };
  assert.equal(cruiseFromAverage(95, expressway, 100), 100);
  assert.equal(cruiseFromAverage(95, expressway, 110), 110);
  assert.equal(cruiseFromAverage(78, expressway, 100), 88); // 制限 80 の区間
  assert.equal(cruiseFromAverage(60, expressway, 100), 70);
  assert.equal(cruiseFromAverage(55, urban, 100), 70);
  assert.equal(cruiseFromAverage(30, general, 100), 39);
  assert.equal(cruiseFromAverage(55, general, 100), 60);
  assert.equal(cruiseFromAverage(10, general, 100), 30);
  assert.equal(stopsFromAverage(true, 30), 0.02);
  assert.equal(stopsFromAverage(false, 15), 1);
  assert.equal(stopsFromAverage(false, 60), 0.1);
  assert.ok(stopsFromAverage(false, 25) > stopsFromAverage(false, 40));
});

test('buildProfile: Google のルートから区間の並びを作る', () => {
  const r = describeGoogleRoute(fakeGoogleRoute());
  const s = resample(r.described.coords, 250);
  const terrain = new Float64Array(s.lat.length).fill(100);
  const p = buildProfile(r, r.described, s, terrain, 100);
  const n = s.seg.length;
  const at = (km) => Math.min(n - 1, Math.round((km * 1000) / s.step));
  assert.equal(p.expressway[at(1)], 0);
  assert.equal(p.expressway[at(8)], 1);
  assert.equal(p.expressway[at(14)], 0);
  assert.ok(Math.abs(p.speed[at(8)] * 3.6 - 100) < 1e-9); // 高速は選んだ巡航速度
  assert.ok(Math.abs(p.speed[at(1)] * 3.6 - 39) < 1e-9); // 一般道は平均より高め
  assert.ok(p.stopsPerKm[at(14)] > p.stopsPerKm[at(1)]); // 遅い道ほど止まる回数が多い
  assert.equal(p.stopsPerKm[at(8)], 0.02);
  // 区間の時間の合計は、渋滞を含む所要時間に合わせる
  const total = p.dur.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(total - r.duration) < 1e-6);
});

test('tidyAddress: 国名と郵便番号を取る', () => {
  assert.equal(tidyAddress('日本、〒100-0005 東京都千代田区丸の内１丁目'), '東京都千代田区丸の内１丁目');
  assert.equal(tidyAddress('〒389-0104 長野県北佐久郡軽井沢町'), '長野県北佐久郡軽井沢町');
  assert.equal(tidyAddress('長野県軽井沢町'), '長野県軽井沢町');
  assert.equal(tidyAddress(undefined), '');
});

test('googleError: 利用者に見せる文面に直す', () => {
  const denied = googleError({ code: 'PERMISSION_DENIED', message: 'Routes API has not been used in project' }, 'ルート検索', 'Routes API');
  assert.ok(denied instanceof UserError);
  assert.match(denied.message, /Routes API/);
  assert.match(googleError(new Error('RESOURCE_EXHAUSTED: quota'), '場所の検索', 'Places API (New)').message, /上限/);
  assert.match(googleError(new Error('something odd'), 'ルート検索', 'Routes API').message, /エラーが起きました/);
});

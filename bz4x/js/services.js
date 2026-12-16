// 外部の地図サービスとのやりとり（ルート検索・場所の検索）。Google マップを使わないときの版。
// Google マップ版は google-services.js にあり、同じ形の結果を返す。
import { describeRoute, mainRoads } from './profile.js';

const OSRM_URL = 'https://router.project-osrm.org/route/v1/driving/';
const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search';
const GSI_SEARCH_URL = 'https://msearch.gsi.go.jp/address-search/AddressSearch';

/** 利用者にそのまま見せられる文面を持つエラー。 */
export class UserError extends Error {}

export const OFFLINE = '通信できませんでした。電波の状態を確かめて、もう一度試してください。';

async function getJson(url, signal, busyMessage) {
  let res;
  try {
    res = await fetch(url, { signal });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new UserError(OFFLINE);
  }
  if (res.status === 429 || res.status >= 500) throw new UserError(busyMessage);
  return { res, data: await res.json().catch(() => null) };
}

/** 候補として受け取るルートの数の上限。 */
const MAX_ROUTES = 3;

/**
 * 車のルートを取得する。points は通る順に並べた { lat, lon }（出発地、経由地…、目的地）。
 * 経由地がないときは、候補のルートも合わせて最大 3 本返す。先頭がサーバーのおすすめ。
 * 返り値は { distance [m], duration [秒], roads: 主な道路名, described: 区間ごとの速度と道路の種類 } の並び。
 */
export async function fetchRoutes(points, { signal } = {}) {
  const pt = (p) => `${p.lon.toFixed(6)},${p.lat.toFixed(6)}`;
  // 候補のルートは、2 地点を結ぶときだけ返ってくる
  const alternatives = points.length === 2 ? `&alternatives=${MAX_ROUTES - 1}` : '';
  const url = `${OSRM_URL}${points.map(pt).join(';')}?overview=full&geometries=geojson&steps=true&annotations=speed${alternatives}`;
  const { data } = await getJson(
    url,
    signal,
    'ルート検索のサーバーが混み合っています。少し待ってから、もう一度試してください。',
  );
  if (!data || data.code !== 'Ok' || !data.routes || !data.routes.length) {
    if (data && (data.code === 'NoRoute' || data.code === 'NoSegment')) {
      throw new UserError('車で通れるルートが見つかりませんでした。地点を道路の近くに置き直してください。');
    }
    throw new UserError('ルートを取得できませんでした。少し待ってから、もう一度試してください。');
  }
  const usable = (r) => r && r.geometry && r.geometry.coordinates.length >= 2 && r.distance >= 50;
  if (!usable(data.routes[0])) {
    throw new UserError('出発地と目的地が近すぎます。別の地点を選んでください。');
  }
  return data.routes
    .filter(usable)
    .slice(0, MAX_ROUTES)
    .map((r) => ({ distance: r.distance, duration: r.duration, roads: mainRoads(r), described: describeRoute(r) }));
}

const LATLON = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*[,、\s]\s*(-?\d{1,3}(?:\.\d+)?)\s*$/;

/** 「35.68, 139.76」のように緯度と経度を直接入れたときは、その地点を返す。そうでなければ null。 */
export function typedCoordinates(q) {
  const m = LATLON.exec(q);
  if (!m) return null;
  const lat = Number(m[1]);
  const lon = Number(m[2]);
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { title: `緯度 ${lat.toFixed(5)}・経度 ${lon.toFixed(5)}`, detail: '入力した座標', lat, lon };
}
const LOOKS_LIKE_ADDRESS = /[都道府県].*[市区町村郡]|[市区町村].*\d|丁目|番地/;

/**
 * 場所を検索する。施設名や駅名は OpenStreetMap（Nominatim）、住所は国土地理院が得意なので
 * 両方に聞いて、入力が住所らしければ国土地理院の結果を先に並べる。
 * 返り値の poiUnavailable は、施設名の検索（Nominatim）が使えなかったことを示す。
 */
export async function searchPlaces(query, { signal } = {}) {
  const q = query.trim();
  if (!q) return { places: [], poiUnavailable: false };
  const typed = typedCoordinates(q);
  if (typed) return { places: [typed], poiUnavailable: false };

  const [poi, address] = await Promise.allSettled([searchNominatim(q, signal), searchGsi(q, signal)]);
  for (const r of [poi, address]) {
    if (r.status === 'rejected' && r.reason && r.reason.name === 'AbortError') throw r.reason;
  }
  if (poi.status === 'rejected' && address.status === 'rejected') throw new UserError(OFFLINE);
  const pois = poi.status === 'fulfilled' ? poi.value : [];
  const addresses = address.status === 'fulfilled' ? byRelevance(address.value, q) : [];

  let merged;
  if (LOOKS_LIKE_ADDRESS.test(q)) merged = [...addresses.slice(0, 4), ...pois];
  else if (pois.length) merged = pois;
  else merged = addresses.slice(0, 6);
  return { places: dedupe(merged).slice(0, 8), poiUnavailable: poi.status === 'rejected' };
}

/** 国土地理院の結果は広く拾われるので、入力をそのまま含む候補を先に並べる。 */
function byRelevance(list, q) {
  const norm = (t) => t.replace(/[\s　「」『』（）()・,、]/g, '');
  const nq = norm(q);
  const score = (x) => (norm(x.title).includes(nq) ? 1 : 0);
  return list
    .map((x, i) => ({ x, i }))
    .sort((a, b) => score(b.x) - score(a.x) || a.i - b.i)
    .map((e) => e.x);
}

async function searchNominatim(q, signal) {
  const url = `${NOMINATIM_URL}?${new URLSearchParams({
    q,
    format: 'jsonv2',
    limit: '6',
    countrycodes: 'jp',
    'accept-language': 'ja',
  })}`;
  const { data } = await getJson(url, signal, OFFLINE);
  // 混雑時などはエラーページが返る。0 件と区別するため、ここでは失敗として扱う
  if (!Array.isArray(data)) throw new UserError(OFFLINE);
  return data
    .map((x) => {
      const parts = String(x.display_name || '').split(', ');
      // 「東京駅;八重洲地下中央口」のように別名が ; で並ぶことがあるので、先頭だけ使う
      const title = String(x.name || parts[0] || q).split(';')[0].trim() || q;
      // 「名前, 通り, 町, 郡, 県, 郵便番号, 日本」を、日本の住所の順に並べ直す
      const rest = parts
        .slice(1)
        .filter((p) => p !== '日本' && !/^\d{3}-?\d{4}$/.test(p))
        .reverse();
      return { title, detail: rest.join(' '), lat: Number(x.lat), lon: Number(x.lon) };
    })
    .filter((x) => Number.isFinite(x.lat) && Number.isFinite(x.lon));
}

async function searchGsi(q, signal) {
  const { data } = await getJson(`${GSI_SEARCH_URL}?${new URLSearchParams({ q })}`, signal, OFFLINE);
  if (!Array.isArray(data)) return [];
  return data
    .map((x) => ({
      title: String((x.properties && x.properties.title) || ''),
      detail: '住所・地名',
      lon: Number(x.geometry && x.geometry.coordinates && x.geometry.coordinates[0]),
      lat: Number(x.geometry && x.geometry.coordinates && x.geometry.coordinates[1]),
    }))
    .filter((x) => x.title && Number.isFinite(x.lat) && Number.isFinite(x.lon));
}

function dedupe(list) {
  const seen = new Set();
  return list.filter((x) => {
    // 同じ名前・同じ所在地の候補（駅の出入口ごとの登録など）は 1 つにまとめる
    const key = `${x.title}|${x.detail}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

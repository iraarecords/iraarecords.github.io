// Google マップでのルート検索と場所の検索。services.js と同じ形の結果を返す。
// どちらも Maps JavaScript API のライブラリ（routes・places）を通して呼ぶ。
import { UserError, OFFLINE, typedCoordinates } from './services.js';
import { describeGoogleRoute } from './google-route.js';

const MAX_ROUTES = 3;

const literal = (point) => ({ lat: point.lat, lng: point.lon });
const value = (owner, key) => (typeof owner[key] === 'function' ? owner[key]() : owner[key]);

function aborted(signal) {
  return signal && signal.aborted ? new DOMException('Aborted', 'AbortError') : null;
}

/** Google から返ったエラーを、利用者に見せる文面に直す。what は「ルート検索」など。 */
export function googleError(err, what, apiName) {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return new UserError(OFFLINE);
  const text = `${(err && err.code) || ''} ${(err && err.message) || ''}`;
  if (/PERMISSION_DENIED|REQUEST_DENIED|API_KEY|ApiNotActivated|not authorized|has not been used|is disabled/i.test(text)) {
    return new UserError(
      `Google の${what}が許可されていません。APIキーの設定で「${apiName}」が使えるようになっているか確かめてください。`,
    );
  }
  if (/RESOURCE_EXHAUSTED|OVER_QUERY_LIMIT|quota/i.test(text)) {
    return new UserError(`Google の${what}が、設定した上限の回数に達しました。時間をおいてから試してください。`);
  }
  if (/UNAVAILABLE|DEADLINE|network|fetch/i.test(text)) return new UserError(OFFLINE);
  return new UserError(`Google の${what}でエラーが起きました。少し待ってから、もう一度試してください。`);
}

/** 住所の先頭に付く国名と郵便番号を取る。 */
export function tidyAddress(address) {
  return String(address || '')
    .replace(/^日本、\s*/, '')
    .replace(/^〒\s*\d{3}-?\d{4}\s*/, '')
    .trim();
}

/** gm は loadGoogleMaps() が返した google.maps。 */
export function googleServices(gm) {
  return {
    /**
     * 車のルートを取得する。points は通る順に並べた { lat, lon }。
     * avoid は 'tolls'（有料道路を使わない）か 'highways'（高速道路を使わない）。
     * 経由地がないときは、候補のルートも合わせて最大 3 本返す。
     */
    async fetchRoutes(points, { signal, avoid = '' } = {}) {
      const request = {
        origin: literal(points[0]),
        destination: literal(points[points.length - 1]),
        travelMode: 'DRIVING',
        // 今の道路の混み具合を考えたルートと所要時間にする
        routingPreference: 'TRAFFIC_AWARE',
        // 候補のルートは、経由地がないときだけ返ってくる
        computeAlternativeRoutes: points.length === 2,
        polylineQuality: 'HIGH_QUALITY',
        language: 'ja',
        region: 'jp',
        fields: ['path', 'legs', 'distanceMeters', 'durationMillis', 'staticDurationMillis', 'description', 'routeLabels'],
      };
      if (points.length > 2) request.intermediates = points.slice(1, -1).map((p) => ({ location: literal(p) }));
      if (avoid === 'tolls') request.routeModifiers = { avoidTolls: true };
      if (avoid === 'highways') request.routeModifiers = { avoidHighways: true };

      let found;
      try {
        const { Route } = await gm.importLibrary('routes');
        found = (await Route.computeRoutes(request)).routes || [];
      } catch (err) {
        throw aborted(signal) || googleError(err, 'ルート検索', 'Routes API');
      }
      if (aborted(signal)) throw aborted(signal);

      // おすすめのルートを先頭にする
      const isDefault = (r) => Array.isArray(r.routeLabels) && r.routeLabels.includes('DEFAULT_ROUTE');
      const sorted = [...found].sort((a, b) => Number(isDefault(b)) - Number(isDefault(a)));
      const routes = [];
      for (const r of sorted) {
        try {
          routes.push(describeGoogleRoute(r));
        } catch {
          /* 線のないルートは使えないので飛ばす */
        }
      }
      if (!routes.length) {
        throw new UserError('車で通れるルートが見つかりませんでした。地点を道路の近くに置き直してください。');
      }
      if (routes[0].distance < 50) throw new UserError('出発地と目的地が近すぎます。別の地点を選んでください。');
      return routes.filter((r) => r.distance >= 50).slice(0, MAX_ROUTES);
    },

    /** 場所を検索する。駅名・施設名・住所のどれでもよい。 */
    async searchPlaces(query, { signal } = {}) {
      const q = query.trim();
      if (!q) return { places: [], poiUnavailable: false };
      const typed = typedCoordinates(q);
      if (typed) return { places: [typed], poiUnavailable: false };

      let found;
      try {
        const { Place } = await gm.importLibrary('places');
        found =
          (
            await Place.searchByText({
              textQuery: q,
              fields: ['displayName', 'formattedAddress', 'location'],
              language: 'ja',
              region: 'jp',
              maxResultCount: 8,
            })
          ).places || [];
      } catch (err) {
        throw aborted(signal) || googleError(err, '場所の検索', 'Places API (New)');
      }
      if (aborted(signal)) throw aborted(signal);

      const places = [];
      for (const p of found) {
        if (!p.location) continue;
        const lat = value(p.location, 'lat');
        const lon = value(p.location, 'lng');
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
        const detail = tidyAddress(p.formattedAddress);
        // Google から得た位置は長く保存しない決まりなので、いつ得たかを添えておく
        places.push({ title: String(p.displayName || detail || q), detail, lat, lon, source: 'google', savedAt: Date.now() });
      }
      return { places, poiUnavailable: false };
    },
  };
}

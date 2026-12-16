// どの地図サービスを使うかを決める。
// Google マップの API キーが保存してあれば Google マップ、なければ国土地理院の地図と無料のルート検索を使う。
// どちらも同じ呼び方（map・fetchRoutes・searchPlaces）で app.js に渡す。
import { LeafletMapView } from './map-leaflet.js';
import { fetchRoutes, searchPlaces } from './services.js';

/**
 * el に地図を作って、地図サービス一式を返す。
 * 返り値の name は 'google' か 'free'。problem は、Google マップを使うはずが使えなかったときの理由。
 * onGoogleRejected は、Google がキーを受け付けなかったとき（地図を作ったあとでわかる）に呼ばれる。
 */
export async function bootProvider(el, { center, zoom, googleKey = '', onGoogleRejected = null }) {
  let problem = '';
  if (googleKey) {
    try {
      // Google マップ用のプログラムは、使うときだけ読み込む
      const [{ loadGoogleMaps, GoogleMapView }, { googleServices }] = await Promise.all([
        import('./map-google.js'),
        import('./google-services.js'),
      ]);
      const gm = await loadGoogleMaps(googleKey, { onAuthFailure: onGoogleRejected });
      const map = await GoogleMapView.create(el, gm, { center, zoom });
      return { name: 'google', map, ...googleServices(gm), problem: '' };
    } catch (err) {
      console.error(err);
      problem = 'load';
      // 作りかけの地図が残っていると、次の地図を作れない
      el.textContent = '';
      el.removeAttribute('style');
    }
  }
  return { name: 'free', map: new LeafletMapView(el, { center, zoom }), fetchRoutes, searchPlaces, problem };
}

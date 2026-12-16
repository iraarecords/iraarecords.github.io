// 地図の表示（Google マップ版）。app.js からは map-leaflet.js の LeafletMapView と同じ呼び方で使う。
// 地点は { lat, lon }、線は [lat, lon] の並びで受け渡す。
import { pinElement, flagElement, pickBox, PIN_SIZE, PIN_TIP } from './map-common.js';

let loading = null;

/**
 * Google マップのプログラム（Maps JavaScript API）を読み込む。key は利用者が自分で用意した API キー。
 * 読み込めたら google.maps を返す。失敗したら kind（'network' か 'timeout'）を持つエラーを投げる。
 * キーが無効なときは、読み込みのあとで Google が onAuthFailure を呼ぶ。
 */
export function loadGoogleMaps(key, { timeoutMs = 12000, onAuthFailure = null } = {}) {
  if (loading) return loading;
  loading = new Promise((resolve, reject) => {
    const fail = (kind) => {
      const err = new Error(`Google Maps could not be loaded (${kind})`);
      err.kind = kind;
      reject(err);
    };
    const timer = setTimeout(() => fail('timeout'), timeoutMs);
    window.gm_authFailure = () => {
      if (onAuthFailure) onAuthFailure();
    };
    window.__bz4xGoogleReady = () => {
      clearTimeout(timer);
      resolve(window.google.maps);
    };
    const script = document.createElement('script');
    script.src = `https://maps.googleapis.com/maps/api/js?${new URLSearchParams({
      key,
      v: 'weekly',
      loading: 'async',
      language: 'ja',
      region: 'JP',
      callback: '__bz4xGoogleReady',
    })}`;
    script.async = true;
    script.onerror = () => {
      clearTimeout(timer);
      fail('network');
    };
    document.head.append(script);
  });
  return loading;
}

const literal = (point) => ({ lat: point.lat, lng: point.lon });
// Google の座標は、値を直接持つものと、関数で返すものがある
const value = (owner, key) => (typeof owner[key] === 'function' ? owner[key]() : owner[key]);
const toPoint = (position) => ({ lat: value(position, 'lat'), lon: value(position, 'lng') });

export class GoogleMapView {
  /** gm は loadGoogleMaps() が返した google.maps。 */
  static async create(el, gm, options) {
    const [maps, marker, core] = await Promise.all([
      gm.importLibrary('maps'),
      gm.importLibrary('marker'),
      gm.importLibrary('core'),
    ]);
    return new GoogleMapView(el, { ...core, ...maps, ...marker }, options);
  }

  constructor(el, lib, { center, zoom }) {
    this.lib = lib;
    this.map = new lib.Map(el, {
      center: literal(center),
      zoom,
      // ピン（AdvancedMarkerElement）を使うには地図の ID が要る。Google が用意している試用の ID を使う
      mapId: 'DEMO_MAP_ID',
      colorScheme: 'FOLLOW_SYSTEM',
      gestureHandling: 'greedy', // 指 1 本で地図を動かせるようにする
      clickableIcons: false, // 施設の印をタップしても、地点を選ぶ吹き出しを出す
      mapTypeControl: false,
      streetViewControl: false,
      fullscreenControl: false,
      cameraControl: false,
      zoomControl: true,
    });
    this.pins = new Map();
    this.routeItems = [];
    this.order = 1;
    this.info = new lib.InfoWindow();
    this.hover = null;
  }

  /** 地図の何もないところをタップしたとき。fn には地点 { lat, lon } を渡す。 */
  onClick(fn) {
    this.map.addListener('click', (e) => {
      if (e.latLng) fn(toPoint(e.latLng));
    });
  }

  /** 部品を地点に合わせて置く。shift は部品の下辺の中央から、地点までのずれ [px]。 */
  marker(point, element, { shiftX = 0, shiftY = 0, ...options } = {}) {
    // 位置合わせは内側の部品をずらして行う。外側の箱は、下辺の中央が地点に置かれる
    const wrap = document.createElement('div');
    wrap.className = 'gm-anchor';
    element.style.translate = `${shiftX}px ${shiftY}px`;
    wrap.append(element);
    return new this.lib.AdvancedMarkerElement({ map: this.map, position: literal(point), content: wrap, ...options });
  }

  /**
   * ピンを立てる。同じ id のピンがあれば置き換える。
   * pin: { lat, lon, kind, text, title, z, onDragEnd(地点), onClick(地点) }
   */
  setPin(id, pin) {
    this.removePin(id);
    const marker = this.marker(pin, pinElement(pin.kind, pin.text), {
      // とがった先は箱の下辺より少し下にある
      shiftY: PIN_SIZE - PIN_TIP[1],
      title: pin.title,
      zIndex: pin.z || 0,
      gmpDraggable: Boolean(pin.onDragEnd),
      gmpClickable: Boolean(pin.onClick),
    });
    if (pin.onDragEnd) marker.addEventListener('gmp-dragend', () => pin.onDragEnd(toPoint(marker.position)));
    if (pin.onClick) marker.addEventListener('gmp-click', () => pin.onClick(toPoint(marker.position)));
    this.pins.set(id, marker);
  }

  removePin(id) {
    const marker = this.pins.get(id);
    if (marker) marker.map = null;
    this.pins.delete(id);
  }

  /** ルートの線と札をすべて消す。 */
  clearRoute() {
    for (const item of this.routeItems) {
      if (typeof item.setMap === 'function') item.setMap(null);
      else item.map = null;
    }
    this.routeItems = [];
    this.setHover(null);
  }

  /** ルートの線を描く。あとから描いた線が上になる。 */
  addLine(points, { color, weight, opacity = 1, dotted = false }) {
    const options = {
      map: this.map,
      path: points.map(([lat, lng]) => ({ lat, lng })),
      clickable: false,
      strokeColor: color,
      strokeWeight: weight,
      strokeOpacity: opacity,
      zIndex: this.order++,
    };
    if (dotted) {
      // 点線は、線そのものを見えなくして、丸い印を等間隔に並べて描く
      options.strokeOpacity = 0;
      options.icons = [
        {
          icon: { path: this.lib.SymbolPath.CIRCLE, scale: weight / 2, fillColor: color, fillOpacity: 1, strokeOpacity: 0 },
          offset: '0',
          repeat: '11px',
        },
      ];
    }
    this.routeItems.push(new this.lib.Polyline(options));
  }

  /** 細い線はタップしにくいので、見えない太い線でタップを受ける。 */
  addHitLine(points, onClick) {
    const line = new this.lib.Polyline({
      map: this.map,
      path: points.map(([lat, lng]) => ({ lat, lng })),
      clickable: true,
      strokeColor: '#000000',
      strokeWeight: 26,
      strokeOpacity: 0.01,
      zIndex: this.order++,
    });
    line.addListener('click', onClick);
    this.routeItems.push(line);
  }

  /** 地点の右に札を立てる。onClick を渡すと押せる札になる。 */
  addFlag(point, text, { onClick = null } = {}) {
    const flag = flagElement(text, Boolean(onClick));
    // 札の左端を地点の 8px 右に、上下の中央を地点に合わせる
    flag.style.translate = 'calc(50% + 8px) 50%';
    const wrap = document.createElement('div');
    wrap.className = 'gm-anchor';
    wrap.append(flag);
    const marker = new this.lib.AdvancedMarkerElement({
      map: this.map,
      position: literal(point),
      content: wrap,
      zIndex: 300,
      gmpClickable: Boolean(onClick),
    });
    if (onClick) marker.addEventListener('gmp-click', onClick);
    this.routeItems.push(marker);
  }

  /** グラフをなぞっている地点の印。null で消す。 */
  setHover(point) {
    if (!point) {
      if (this.hover) this.hover.map = null;
      return;
    }
    if (!this.hover) {
      const dot = document.createElement('div');
      dot.className = 'hover-dot';
      // 印の中心を地点に合わせる
      dot.style.translate = '0 50%';
      const wrap = document.createElement('div');
      wrap.className = 'gm-anchor';
      wrap.append(dot);
      this.hover = new this.lib.AdvancedMarkerElement({ content: wrap, zIndex: 400 });
    }
    this.hover.position = literal(point);
    this.hover.map = this.map;
  }

  /** 選択肢のボタンを並べた吹き出しを出す。actions は [ラベル, 実行する処理, 押せないなら true]。 */
  openPick(point, title, actions) {
    // 見出しは吹き出しの上の段（閉じるボタンの横）に出す
    this.info.setOptions({
      headerContent: title,
      content: pickBox('', actions, () => this.closePick()),
      position: literal(point),
    });
    this.info.open({ map: this.map, shouldFocus: false });
  }

  closePick() {
    this.info.close();
  }

  /** 渡した地点がすべて入るように表示範囲を合わせる。 */
  fit(points, padding) {
    const bounds = new this.lib.LatLngBounds();
    for (const [lat, lng] of points) bounds.extend({ lat, lng });
    this.map.fitBounds(bounds, padding);
  }

  /** 1 地点を中心にする。今より広い範囲を見ているときは minZoom まで寄る。 */
  focus(point, minZoom) {
    this.map.setCenter(literal(point));
    this.map.setZoom(Math.max(this.map.getZoom() || 0, minZoom));
  }

  /** 画面の向きや幅が変わったあとに呼ぶ。Google の地図は自分で大きさを取り直すので、何もしない。 */
  resize() {}
}

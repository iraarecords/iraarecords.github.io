// 地図の表示（国土地理院の地図を Leaflet で出す版）。
// app.js からは map-google.js の GoogleMapView と同じ呼び方で使う。
// 地点は { lat, lon }、線は [lat, lon] の並びで受け渡す。
import { pinElement, flagElement, pickBox, PIN_SIZE, PIN_TIP } from './map-common.js';

const L = window.L;

export class LeafletMapView {
  constructor(el, { center, zoom }) {
    this.map = L.map(el, { zoomControl: true }).setView([center.lat, center.lon], zoom);
    L.tileLayer('https://cyberjapandata.gsi.go.jp/xyz/pale/{z}/{x}/{y}.png', {
      minZoom: 5,
      maxZoom: 18,
      attribution:
        '<a href="https://maps.gsi.go.jp/development/ichiran.html" target="_blank" rel="noopener">国土地理院</a>',
    }).addTo(this.map);
    this.map.attributionControl.setPrefix(false);
    this.pins = new Map();
    this.routeLayer = L.layerGroup().addTo(this.map);
    this.hoverDot = L.circleMarker([0, 0], {
      radius: 7,
      color: '#ffffff',
      weight: 2,
      fillColor: '#17212b',
      fillOpacity: 1,
      interactive: false,
    });
  }

  /** 地図の何もないところをタップしたとき。fn には地点 { lat, lon } を渡す。 */
  onClick(fn) {
    this.map.on('click', (e) => fn({ lat: e.latlng.lat, lon: e.latlng.lng }));
  }

  /**
   * ピンを立てる。同じ id のピンがあれば置き換える。
   * pin: { lat, lon, kind, text, title, z, onDragEnd(地点), onClick(地点) }
   */
  setPin(id, pin) {
    this.removePin(id);
    const marker = L.marker([pin.lat, pin.lon], {
      icon: L.divIcon({
        className: '',
        html: pinElement(pin.kind, pin.text).outerHTML,
        iconSize: [PIN_SIZE, PIN_SIZE],
        iconAnchor: PIN_TIP,
      }),
      draggable: Boolean(pin.onDragEnd),
      title: pin.title,
      zIndexOffset: pin.z || 0,
    }).addTo(this.map);
    const here = () => {
      const ll = marker.getLatLng();
      return { lat: ll.lat, lon: ll.lng };
    };
    if (pin.onDragEnd) marker.on('dragend', () => pin.onDragEnd(here()));
    if (pin.onClick) marker.on('click', () => pin.onClick(here()));
    this.pins.set(id, marker);
  }

  removePin(id) {
    const marker = this.pins.get(id);
    if (marker) marker.remove();
    this.pins.delete(id);
  }

  /** ルートの線と札をすべて消す。 */
  clearRoute() {
    this.routeLayer.clearLayers();
    this.setHover(null);
  }

  /** ルートの線を描く。あとから描いた線が上になる。 */
  addLine(points, { color, weight, opacity = 1, dotted = false }) {
    L.polyline(points, { color, weight, opacity, dashArray: dotted ? '2 9' : null, interactive: false }).addTo(
      this.routeLayer,
    );
  }

  /** 細い線はタップしにくいので、見えない太い線でタップを受ける。 */
  addHitLine(points, onClick) {
    L.polyline(points, { color: '#000000', weight: 26, opacity: 0, bubblingMouseEvents: false })
      .on('click', onClick)
      .addTo(this.routeLayer);
  }

  /** 地点の右に札を立てる。onClick を渡すと押せる札になる。 */
  addFlag(point, text, { onClick = null } = {}) {
    const marker = L.marker([point.lat, point.lon], {
      icon: L.divIcon({
        className: '',
        html: flagElement(text, Boolean(onClick)).outerHTML,
        iconSize: null,
        iconAnchor: [-8, 10],
      }),
      interactive: Boolean(onClick),
      keyboard: false,
      bubblingMouseEvents: false,
    });
    if (onClick) marker.on('click', onClick);
    marker.addTo(this.routeLayer);
  }

  /** グラフをなぞっている地点の印。null で消す。 */
  setHover(point) {
    if (!point) {
      this.hoverDot.remove();
      return;
    }
    this.hoverDot.setLatLng([point.lat, point.lon]).addTo(this.map);
  }

  /** 選択肢のボタンを並べた吹き出しを出す。actions は [ラベル, 実行する処理, 押せないなら true]。 */
  openPick(point, title, actions) {
    const box = pickBox(title, actions, () => this.closePick());
    L.popup({ closeButton: false, offset: [0, -2] }).setLatLng([point.lat, point.lon]).setContent(box).openOn(this.map);
  }

  closePick() {
    this.map.closePopup();
  }

  /** 渡した地点がすべて入るように表示範囲を合わせる。 */
  fit(points, padding) {
    this.map.fitBounds(points, { padding: [padding, padding] });
  }

  /** 1 地点を中心にする。今より広い範囲を見ているときは minZoom まで寄る。 */
  focus(point, minZoom) {
    this.map.setView([point.lat, point.lon], Math.max(this.map.getZoom(), minZoom));
  }

  /** 画面の向きや幅が変わったあとに呼ぶ。 */
  resize() {
    this.map.invalidateSize();
  }
}

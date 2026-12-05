// 国土地理院の標高タイル（PNG, 約10mメッシュ）から標高を読む。
// 仕様: https://maps.gsi.go.jp/development/demtile.html

const TILE_URL = 'https://cyberjapandata.gsi.go.jp/xyz/dem_png/{z}/{x}/{y}.png';
const SIZE = 256;

/** ルートが長いほど粗いタイルを使い、通信量を抑える。1画素は z13 で約19m、z11 で約76m。 */
export function demZoom(totalM) {
  if (totalM <= 80_000) return 13;
  if (totalM <= 300_000) return 12;
  return 11;
}

/** 緯度経度 → タイル座標（小数部がタイル内の位置）。 */
export function tilePoint(lat, lon, z) {
  const n = 2 ** z;
  const s = Math.sin((lat * Math.PI) / 180);
  return {
    x: ((lon + 180) / 360) * n,
    y: (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n,
  };
}

/** 画素の RGB → 標高 [m]。データなしは NaN。 */
export function decodeElevation(r, g, b) {
  const v = r * 65536 + g * 256 + b;
  if (v === 8388608) return NaN;
  return (v < 8388608 ? v : v - 16777216) * 0.01;
}

export class DemSampler {
  constructor() {
    this.tiles = new Map(); // 'z/x/y' → Promise<Float32Array | null>
    this.canvas = null;
  }

  /** 各地点の地表の標高を返す。onProgress(読み込み済み, 全体) を呼ぶ。 */
  async sample(lat, lon, z, { signal, onProgress } = {}) {
    const n = lat.length;
    const keys = new Array(n);
    const px = new Float64Array(n);
    const py = new Float64Array(n);
    const needed = new Set();
    for (let i = 0; i < n; i++) {
      const p = tilePoint(lat[i], lon[i], z);
      const tx = Math.floor(p.x);
      const ty = Math.floor(p.y);
      keys[i] = `${z}/${tx}/${ty}`;
      px[i] = (p.x - tx) * SIZE - 0.5;
      py[i] = (p.y - ty) * SIZE - 0.5;
      needed.add(keys[i]);
    }

    const list = [...needed];
    let done = 0;
    let next = 0;
    const worker = async () => {
      while (next < list.length) {
        const key = list[next++];
        await this.load(key, signal);
        done++;
        if (onProgress) onProgress(done, list.length);
      }
    };
    await Promise.all(Array.from({ length: Math.min(6, list.length) }, worker));

    const out = new Float64Array(n);
    let missing = 0;
    for (let i = 0; i < n; i++) {
      const tile = await this.tiles.get(keys[i]);
      out[i] = tile ? bilinear(tile, px[i], py[i]) : NaN;
      if (!Number.isFinite(out[i])) missing++;
    }
    return { elevation: out, missing, tiles: list.length };
  }

  load(key, signal) {
    let p = this.tiles.get(key);
    if (!p) {
      p = this.fetchTile(key, signal);
      this.tiles.set(key, p);
      // 失敗したタイルは次の計算で取り直せるように覚えない
      p.catch(() => this.tiles.delete(key));
    }
    return p;
  }

  async fetchTile(key, signal) {
    const [z, x, y] = key.split('/');
    const url = TILE_URL.replace('{z}', z).replace('{x}', x).replace('{y}', y);
    const res = await fetch(url, { signal });
    if (res.status === 404) return null; // 海上や国外はタイルがない
    if (!res.ok) throw new Error(`標高タイルを取得できませんでした (${res.status})`);
    const rgba = await this.decode(await res.blob());
    const elev = new Float32Array(SIZE * SIZE);
    for (let i = 0; i < elev.length; i++) {
      elev[i] = decodeElevation(rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2]);
    }
    return elev;
  }

  async decode(blob) {
    let image;
    if (typeof createImageBitmap === 'function') {
      try {
        // 色の変換が入ると標高の値が変わってしまうので止める
        image = await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      } catch {
        image = await createImageBitmap(blob);
      }
    } else {
      image = await loadImage(blob);
    }
    if (!this.canvas) {
      this.canvas = document.createElement('canvas');
      this.canvas.width = SIZE;
      this.canvas.height = SIZE;
      this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
    }
    // 描画と読み出しの間に await を挟まない（同時に複数のタイルを処理するため）
    this.ctx.clearRect(0, 0, SIZE, SIZE);
    this.ctx.drawImage(image, 0, 0);
    const data = this.ctx.getImageData(0, 0, SIZE, SIZE).data;
    if (image.close) image.close();
    return data;
  }
}

function loadImage(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('標高タイルを読み込めませんでした'));
    };
    img.src = url;
  });
}

function bilinear(tile, x, y) {
  const cx = Math.min(SIZE - 1, Math.max(0, x));
  const cy = Math.min(SIZE - 1, Math.max(0, y));
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const x1 = Math.min(SIZE - 1, x0 + 1);
  const y1 = Math.min(SIZE - 1, y0 + 1);
  const fx = cx - x0;
  const fy = cy - y0;
  const corners = [
    [tile[y0 * SIZE + x0], (1 - fx) * (1 - fy)],
    [tile[y0 * SIZE + x1], fx * (1 - fy)],
    [tile[y1 * SIZE + x0], (1 - fx) * fy],
    [tile[y1 * SIZE + x1], fx * fy],
  ];
  let sum = 0;
  let weight = 0;
  for (const [v, w] of corners) {
    if (Number.isFinite(v)) {
      sum += v * w;
      weight += w;
    }
  }
  if (weight > 0) return sum / weight;
  // 重みが 0 の角だけにデータがある場合
  for (const [v] of corners) if (Number.isFinite(v)) return v;
  return NaN;
}

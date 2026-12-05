// 道のりに沿った「残量」と「標高」のグラフ。単位が違うので軸は共有せず、
// 横軸（距離）をそろえた2枚に分ける。指やマウスでなぞると、その地点の値が出る。

const NS = 'http://www.w3.org/2000/svg';
const MARGIN = { left: 38, right: 46, top: 16 };
const SOC_PLOT_H = 112;
const ELEV_PLOT_H = 88;
const X_AXIS_H = 20;

function el(name, attrs = {}, text) {
  const node = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text !== undefined) node.textContent = text;
  return node;
}

/** きりのよい目盛りを返す。 */
export function niceTicks(min, max, target = 4) {
  const span = max - min || 1;
  const raw = span / target;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => span / s <= target + 0.5) || 10 * pow;
  const ticks = [];
  for (let v = Math.ceil(min / step - 1e-9) * step; v <= max + step * 1e-9; v += step) ticks.push(Math.round(v * 1e6) / 1e6 + 0); // + 0 で −0 を 0 にする
  return ticks;
}

const num = (v) => Math.round(v).toLocaleString('ja-JP');

export class TripCharts {
  /** root: グラフを入れる要素。onHover(index | null) は、なぞっている地点を地図に伝える。 */
  constructor(root, onHover) {
    this.root = root;
    this.onHover = onHover || (() => {});
    this.data = null;
    this.index = null;
    this.width = 0;

    root.addEventListener('pointerdown', (e) => this.track(e));
    root.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'mouse' || e.buttons || e.pressure > 0) this.track(e);
    });
    root.addEventListener('pointerleave', (e) => {
      if (e.pointerType === 'mouse') this.setIndex(null);
    });
    root.addEventListener('blur', () => this.setIndex(null));
    root.addEventListener('keydown', (e) => this.key(e));
    document.addEventListener('pointerdown', (e) => {
      if (!root.contains(e.target)) this.setIndex(null);
    });
    if (typeof ResizeObserver === 'function') {
      new ResizeObserver(() => {
        if (this.data && Math.abs(root.clientWidth - this.width) > 1) this.draw();
      }).observe(root);
    }
  }

  /** data: { distKm[], soc[], elev[], reservePct, minIndex } */
  render(data) {
    this.data = data;
    this.index = null;
    this.draw();
  }

  draw() {
    const { root, data } = this;
    const width = Math.max(260, root.clientWidth);
    this.width = root.clientWidth;
    const n = data.distKm.length;
    const total = data.distKm[n - 1] || 1;
    const x0 = MARGIN.left;
    const x1 = width - MARGIN.right;
    this.x = (km) => x0 + ((x1 - x0) * km) / total;
    this.kmAt = (px) => ((px - x0) / (x1 - x0)) * total;
    // 線は画面の幅に合わせて間引く（最大でおよそ1画素に1点）
    const stride = Math.max(1, Math.ceil(n / (x1 - x0)));

    root.textContent = '';

    // ---- 残量 ----
    const socMin = Math.min(...data.soc);
    const socLo = socMin < 0 ? Math.floor(socMin / 20) * 20 : 0;
    const socY = this.scale(socLo, 100, SOC_PLOT_H);
    const soc = this.figure('soc', '電池残量', '%', SOC_PLOT_H + MARGIN.top + 6, width);
    for (const t of niceTicks(socLo, 100, 4)) {
      soc.svg.append(el('line', { class: t === 0 ? 'axis' : 'grid', x1: x0, x2: x1, y1: socY(t), y2: socY(t) }));
      soc.svg.append(el('text', { x: x0 - 6, y: socY(t) + 4, 'text-anchor': 'end' }, String(t)));
    }
    if (data.reservePct > 0 && data.reservePct < 100) {
      const y = socY(data.reservePct);
      soc.svg.append(el('line', { class: 'ref', x1: x0, x2: x1, y1: y, y2: y }));
      soc.svg.append(el('text', { x: x0 + 4, y: y - 4 }, `残したい残量 ${data.reservePct}%`));
    }
    this.series(soc.svg, data.distKm, data.soc, socY, socY(0), stride);
    const last = n - 1;
    soc.svg.append(el('circle', { class: 'dot', cx: this.x(data.distKm[last]), cy: socY(data.soc[last]), r: 4 }));
    soc.svg.append(
      el('text', { class: 'label', x: x1 + 8, y: socY(data.soc[last]) + 4 }, `${Math.floor(data.soc[last])}%`),
    );
    // 途中の最低値が到着時よりはっきり低いときだけ、その点にも印を付ける
    const mi = data.minIndex;
    if (mi > 0 && mi < last && data.soc[mi] < data.soc[last] - 1) {
      const cx = this.x(data.distKm[mi]);
      const cy = socY(data.soc[mi]);
      soc.svg.append(el('circle', { class: 'dot', cx, cy, r: 4 }));
      const anchor = cx > x1 - 60 ? 'end' : cx < x0 + 60 ? 'start' : 'middle';
      soc.svg.append(
        el('text', { class: 'label', x: cx, y: Math.min(cy + 18, socY(socLo) - 4), 'text-anchor': anchor }, `最低 ${Math.floor(data.soc[mi])}%`),
      );
    }

    // ---- 標高 ----
    let eMin = Math.min(...data.elev);
    let eMax = Math.max(...data.elev);
    // 平らな道が山のように見えないよう、縦の幅は最低 100m とる
    if (eMax - eMin < 100) eMax = eMin + 100;
    const eTicks = niceTicks(Math.max(0, eMin - (eMax - eMin) * 0.05), eMax, 3);
    const eStep = eTicks.length > 1 ? eTicks[1] - eTicks[0] : 100;
    // 海沿いでわずかに 0m を下回っても、軸を −500m まで広げない
    const eLo = eMin > -30 ? Math.floor(Math.max(0, eMin) / eStep) * eStep : Math.floor(eMin / eStep) * eStep;
    const eHi = Math.ceil(eMax / eStep) * eStep;
    const elevY = this.scale(eLo, eHi, ELEV_PLOT_H);
    const elev = this.figure('elev', '道路の標高', 'm', ELEV_PLOT_H + MARGIN.top + X_AXIS_H, width);
    for (let t = eLo; t <= eHi + 1e-6; t += eStep) {
      elev.svg.append(el('line', { class: t === eLo ? 'axis' : 'grid', x1: x0, x2: x1, y1: elevY(t), y2: elevY(t) }));
      elev.svg.append(el('text', { x: x0 - 6, y: elevY(t) + 4, 'text-anchor': 'end' }, num(t)));
    }
    const elevShown = eMin < eLo ? Array.from(data.elev, (v) => Math.max(v, eLo)) : data.elev;
    this.series(elev.svg, data.distKm, elevShown, elevY, elevY(eLo), stride);
    let top = 0;
    for (let i = 1; i < n; i++) if (data.elev[i] > data.elev[top]) top = i;
    const tx = this.x(data.distKm[top]);
    elev.svg.append(el('circle', { class: 'dot', cx: tx, cy: elevY(data.elev[top]), r: 4 }));
    const tAnchor = tx > x1 - 50 ? 'end' : tx < x0 + 50 ? 'start' : 'middle';
    elev.svg.append(
      el('text', { class: 'label', x: tx, y: elevY(data.elev[top]) - 8, 'text-anchor': tAnchor }, `最高 ${num(data.elev[top])}m`),
    );
    const xAxisY = MARGIN.top + ELEV_PLOT_H;
    for (const t of niceTicks(0, total, width < 420 ? 4 : 6)) {
      if (t > total) continue;
      elev.svg.append(el('text', { x: this.x(t), y: xAxisY + 15, 'text-anchor': 'middle' }, num(t)));
    }
    const xTitle = document.createElement('p');
    xTitle.className = 'x-title';
    xTitle.textContent = '出発地からの距離（km）';
    root.append(xTitle);

    // ---- なぞったときの縦線・点・吹き出し ----
    this.cross = [soc, elev].map((f, k) => {
      const h = k === 0 ? SOC_PLOT_H : ELEV_PLOT_H;
      const line = el('line', { class: 'cross', y1: MARGIN.top, y2: MARGIN.top + h, visibility: 'hidden' });
      const dot = el('circle', { class: 'dot', r: 4, visibility: 'hidden' });
      f.svg.append(line, dot);
      return { line, dot, y: k === 0 ? socY : elevY, values: k === 0 ? data.soc : data.elev };
    });
    this.tip = document.createElement('div');
    this.tip.className = 'tip';
    this.tip.hidden = true;
    this.tipX = document.createElement('div');
    this.tipX.className = 'tip-x';
    this.tipSoc = this.tipRow('soc', '残量');
    this.tipElev = this.tipRow('elev', '標高');
    this.tip.append(this.tipX, this.tipSoc.row, this.tipElev.row);
    root.append(this.tip);
    if (this.index !== null) this.setIndex(Math.min(this.index, n - 1));
  }

  scale(lo, hi, height) {
    return (v) => MARGIN.top + height - ((v - lo) / (hi - lo)) * height;
  }

  figure(kind, title, unit, height, width) {
    const fig = document.createElement('figure');
    fig.className = `chart ${kind}`;
    const cap = document.createElement('figcaption');
    cap.textContent = title;
    const u = document.createElement('span');
    u.className = 'unit';
    u.textContent = `（${unit}）`;
    cap.append(u);
    const svg = el('svg', { viewBox: `0 0 ${width} ${height}`, width, height, role: 'img', 'aria-label': title });
    fig.append(cap, svg);
    this.root.append(fig);
    return { fig, svg };
  }

  series(svg, xs, ys, y, baseY, stride) {
    const n = xs.length;
    let d = '';
    for (let i = 0; i < n; i += stride) d += `${d ? 'L' : 'M'}${this.x(xs[i]).toFixed(1)},${y(ys[i]).toFixed(1)}`;
    if ((n - 1) % stride) d += `L${this.x(xs[n - 1]).toFixed(1)},${y(ys[n - 1]).toFixed(1)}`;
    const area = `${d}L${this.x(xs[n - 1]).toFixed(1)},${baseY.toFixed(1)}L${this.x(xs[0]).toFixed(1)},${baseY.toFixed(1)}Z`;
    svg.append(el('path', { class: 'area', d: area }), el('path', { class: 'line', d }));
  }

  tipRow(kind, label) {
    const row = document.createElement('div');
    row.className = 'tip-row';
    const key = document.createElement('span');
    key.className = `tip-key ${kind}`;
    const value = document.createElement('strong');
    const name = document.createElement('span');
    name.textContent = label;
    row.append(key, value, name);
    return { row, value };
  }

  track(e) {
    if (!this.data) return;
    const rect = this.root.getBoundingClientRect();
    const km = this.kmAt(e.clientX - rect.left);
    const { distKm } = this.data;
    const n = distKm.length;
    // 距離は等間隔なので、割合から最も近い点を直接求める
    const i = Math.round((km / distKm[n - 1]) * (n - 1));
    this.setIndex(Math.min(n - 1, Math.max(0, i)));
  }

  key(e) {
    if (!this.data) return;
    const n = this.data.distKm.length;
    const jump = Math.max(1, Math.round(n / 50));
    const cur = this.index === null ? 0 : this.index;
    let next = null;
    if (e.key === 'ArrowRight') next = cur + jump;
    else if (e.key === 'ArrowLeft') next = cur - jump;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = n - 1;
    else if (e.key === 'Escape') {
      this.setIndex(null);
      return;
    } else return;
    e.preventDefault();
    this.setIndex(Math.min(n - 1, Math.max(0, next)));
  }

  setIndex(i) {
    if (!this.data || !this.cross) return;
    this.index = i;
    if (i === null) {
      for (const c of this.cross) {
        c.line.setAttribute('visibility', 'hidden');
        c.dot.setAttribute('visibility', 'hidden');
      }
      this.tip.hidden = true;
      this.onHover(null);
      return;
    }
    const d = this.data;
    const px = this.x(d.distKm[i]);
    for (const c of this.cross) {
      c.line.setAttribute('x1', px);
      c.line.setAttribute('x2', px);
      c.line.setAttribute('visibility', 'visible');
      c.dot.setAttribute('cx', px);
      c.dot.setAttribute('cy', c.y(c.values[i]));
      c.dot.setAttribute('visibility', 'visible');
    }
    this.tipX.textContent = `${d.distKm[i].toFixed(1)} km 地点`;
    this.tipSoc.value.textContent = `${Math.floor(d.soc[i])}%`;
    this.tipElev.value.textContent = `${num(d.elev[i])} m`;
    this.tip.hidden = false;
    const w = this.tip.offsetWidth;
    const left = px + 12 + w > this.root.clientWidth ? px - 12 - w : px + 12;
    this.tip.style.left = `${Math.max(0, left)}px`;
    this.tip.style.top = `${this.root.firstElementChild.offsetTop + 22}px`;
    this.onHover(i);
  }
}

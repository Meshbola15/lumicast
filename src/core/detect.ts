// Finder-pattern detection on a camera image.
// Finders are 7x7 squares with 1:1:3:1:1 black/white/black/white/black rings.
// We binarise with a local-mean threshold, scan rows for the 1:1:3:1:1 run
// ratio, cross-check vertically and horizontally, and cluster the hits.

import type { Pt } from './homography.ts';

export interface Finder {
  x: number;
  y: number;
  /** Estimated module (cell) size in pixels. */
  module: number;
  /** Number of scanlines that hit this finder. */
  count: number;
}

export function toGray(rgba: Uint8ClampedArray | Uint8Array, w: number, h: number, out?: Uint8Array): Uint8Array {
  const g = out && out.length >= w * h ? out : new Uint8Array(w * h);
  for (let i = 0, o = 0; i < w * h; i++, o += 4) g[i] = (rgba[o] * 77 + rgba[o + 1] * 150 + rgba[o + 2] * 29) >> 8;
  return g;
}

/** Luminance at half resolution (2x2 box average). */
export function toGrayHalf(rgba: Uint8ClampedArray | Uint8Array, w: number, dw: number, dh: number, out?: Uint8Array): Uint8Array {
  const g = out && out.length >= dw * dh ? out : new Uint8Array(dw * dh);
  for (let y = 0; y < dh; y++) {
    const r0 = 2 * y * w * 4;
    const r1 = r0 + w * 4;
    for (let x = 0; x < dw; x++) {
      const a = r0 + x * 8;
      const b = r1 + x * 8;
      const R = rgba[a] + rgba[a + 4] + rgba[b] + rgba[b + 4];
      const G = rgba[a + 1] + rgba[a + 5] + rgba[b + 1] + rgba[b + 5];
      const B = rgba[a + 2] + rgba[a + 6] + rgba[b + 2] + rgba[b + 6];
      g[y * dw + x] = (R * 77 + G * 150 + B * 29) >> 10;
    }
  }
  return g;
}

/**
 * 1 = dark. Threshold = 0.85 x local mean over a (2r+1)^2 window, evaluated once
 * per 8x8 pixel block (so the per-pixel work is a single compare).
 */
export function binarize(gray: Uint8Array, w: number, h: number, out?: Uint8Array, integral?: Uint32Array): Uint8Array {
  const bin = out && out.length >= w * h ? out : new Uint8Array(w * h);
  const W1 = w + 1;
  const ii = integral && integral.length >= W1 * (h + 1) ? integral : new Uint32Array(W1 * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    const o = (y + 1) * W1;
    const p = y * W1;
    const g = y * w;
    for (let x = 0; x < w; x++) {
      row += gray[g + x];
      ii[o + x + 1] = ii[p + x + 1] + row;
    }
  }
  const r = Math.max(6, Math.round(Math.min(w, h) / 24));
  const B = 8;
  const bw = Math.ceil(w / B);
  const bh = Math.ceil(h / B);
  const thr = new Uint8Array(bw * bh);
  for (let by = 0; by < bh; by++) {
    const cy = by * B + B / 2;
    const y0 = Math.max(0, cy - r);
    const y1 = Math.min(h, cy + r);
    for (let bx = 0; bx < bw; bx++) {
      const cx = bx * B + B / 2;
      const x0 = Math.max(0, cx - r);
      const x1 = Math.min(w, cx + r);
      const sum = ii[y1 * W1 + x1] - ii[y1 * W1 + x0] - ii[y0 * W1 + x1] + ii[y0 * W1 + x0];
      thr[by * bw + bx] = Math.min(255, Math.round((sum * 0.85) / ((x1 - x0) * (y1 - y0))));
    }
  }
  for (let y = 0; y < h; y++) {
    const tr = (y >> 3) * bw;
    const g = y * w;
    for (let x = 0; x < w; x++) bin[g + x] = gray[g + x] < thr[tr + (x >> 3)] ? 1 : 0;
  }
  return bin;
}

function ratioOk(s: number[], tol = 0.5): boolean {
  const total = s[0] + s[1] + s[2] + s[3] + s[4];
  if (total < 7) return false;
  const m = total / 7;
  const v = m * tol;
  return (
    Math.abs(s[0] - m) < v &&
    Math.abs(s[1] - m) < v &&
    Math.abs(s[2] - 3 * m) < 3 * v &&
    Math.abs(s[3] - m) < v &&
    Math.abs(s[4] - m) < v
  );
}

/**
 * Walk through (cx,cy) along (dx,dy) and measure the 5 runs.
 * Returns the refined centre coordinate along the walk axis and the total length.
 */
function crossCheck(
  bin: Uint8Array,
  w: number,
  h: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number,
  maxCount: number,
): { center: number; total: number } | null {
  const at = (k: number) => {
    const x = cx + dx * k;
    const y = cy + dy * k;
    if (x < 0 || y < 0 || x >= w || y >= h) return -1;
    return bin[y * w + x];
  };
  if (at(0) !== 1) return null;
  const s = [0, 0, 0, 0, 0];
  let k = 0;
  while (at(k) === 1) {
    s[2]++;
    k--;
  }
  const a = k + 1;
  while (at(k) === 0 && s[1] <= maxCount) {
    s[1]++;
    k--;
  }
  if (at(k) !== 1 || s[1] > maxCount) return null;
  while (at(k) === 1 && s[0] <= maxCount) {
    s[0]++;
    k--;
  }
  if (s[0] > maxCount) return null;
  k = 1;
  while (at(k) === 1) {
    s[2]++;
    k++;
  }
  const b = k;
  while (at(k) === 0 && s[3] <= maxCount) {
    s[3]++;
    k++;
  }
  if (at(k) !== 1 || s[3] > maxCount) return null;
  while (at(k) === 1 && s[4] <= maxCount) {
    s[4]++;
    k++;
  }
  if (s[4] > maxCount) return null;
  if (!ratioOk(s, 0.6)) return null;
  const base = dx ? cx : cy;
  return { center: base + (a + b) / 2, total: s[0] + s[1] + s[2] + s[3] + s[4] };
}

export function findFinders(bin: Uint8Array, w: number, h: number, rowStep = 1, roi?: [number, number, number, number]): Finder[] {
  const found: Finder[] = [];
  const [rx0, ry0, rx1, ry1] = roi ?? [0, 0, w, h];
  const runs = new Int32Array(rx1 - rx0 + 2);
  const starts = new Int32Array(rx1 - rx0 + 2);
  for (let y = ry0; y < ry1; y += rowStep) {
    // run-length encode the row; runs alternate colour
    let nr = 0;
    let first = bin[y * w + rx0];
    let cur = first;
    let len = 0;
    let start = rx0;
    for (let x = rx0; x < rx1; x++) {
      const v = bin[y * w + x];
      if (v === cur) len++;
      else {
        starts[nr] = start;
        runs[nr++] = len;
        cur = v;
        len = 1;
        start = x;
      }
    }
    starts[nr] = start;
    runs[nr++] = len;
    // first black run index
    for (let i = first === 1 ? 0 : 1; i + 4 < nr; i += 2) {
      const s = [runs[i], runs[i + 1], runs[i + 2], runs[i + 3], runs[i + 4]];
      if (!ratioOk(s)) continue;
      const total = s[0] + s[1] + s[2] + s[3] + s[4];
      const cx0 = Math.floor(starts[i + 2] + runs[i + 2] / 2);
      const v = crossCheck(bin, w, h, cx0, y, 0, 1, Math.ceil(total / 2));
      if (!v || Math.abs(v.total - total) > total * 0.6) continue;
      const cy = v.center;
      const hz = crossCheck(bin, w, h, cx0, Math.floor(cy), 1, 0, Math.ceil(total / 2));
      if (!hz || Math.abs(hz.total - total) > total * 0.6) continue;
      const cx = hz.center;
      const module = (v.total + hz.total) / 14;
      let merged = false;
      for (const f of found) {
        if (Math.abs(f.x - cx) <= module * 1.5 && Math.abs(f.y - cy) <= module * 1.5 && Math.abs(f.module - module) <= Math.max(f.module, module) * 0.5) {
          const n = f.count + 1;
          f.x = (f.x * f.count + cx) / n;
          f.y = (f.y * f.count + cy) / n;
          f.module = (f.module * f.count + module) / n;
          f.count = n;
          merged = true;
          break;
        }
      }
      if (!merged) found.push({ x: cx, y: cy, module, count: 1 });
    }
  }
  return found;
}

function cross(o: Pt, a: Pt, b: Pt): number {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

/** Sort 4 points clockwise (in y-down image coordinates) around their centroid. */
export function orderClockwise(pts: Pt[]): Pt[] {
  const cx = (pts[0][0] + pts[1][0] + pts[2][0] + pts[3][0]) / 4;
  const cy = (pts[0][1] + pts[1][1] + pts[2][1] + pts[3][1]) / 4;
  return [...pts].sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
}

export interface Quad {
  pts: Pt[];
  module: number;
  area: number;
}

/** Pick plausible 4-finder quads, biggest first. */
export function pickQuads(finders: Finder[], max = 3): Quad[] {
  const minCount = finders.length > 4 ? 2 : 1;
  const cs = finders.filter((f) => f.count >= minCount).sort((a, b) => b.count - a.count).slice(0, 10);
  const out: Quad[] = [];
  const n = cs.length;
  for (let a = 0; a < n; a++)
    for (let b = a + 1; b < n; b++)
      for (let c = b + 1; c < n; c++)
        for (let d = c + 1; d < n; d++) {
          const f = [cs[a], cs[b], cs[c], cs[d]];
          const ms = f.map((x) => x.module);
          const mmin = Math.min(...ms);
          const mmax = Math.max(...ms);
          if (mmax > mmin * 2.2) continue;
          const pts = orderClockwise(f.map((x) => [x.x, x.y] as Pt));
          let sign = 0;
          let convex = true;
          for (let i = 0; i < 4; i++) {
            const cr = cross(pts[i], pts[(i + 1) % 4], pts[(i + 2) % 4]);
            const sg = Math.sign(cr);
            if (sg === 0 || (sign && sg !== sign)) {
              convex = false;
              break;
            }
            sign = sg;
          }
          if (!convex) continue;
          const module = (ms[0] + ms[1] + ms[2] + ms[3]) / 4;
          let minSide = Infinity;
          for (let i = 0; i < 4; i++) {
            const p = pts[i];
            const q = pts[(i + 1) % 4];
            minSide = Math.min(minSide, Math.hypot(p[0] - q[0], p[1] - q[1]));
          }
          if (minSide < module * 14) continue;
          const area = Math.abs(cross(pts[0], pts[1], pts[2]) + cross(pts[0], pts[2], pts[3])) / 2;
          out.push({ pts, module, area });
        }
  out.sort((p, q) => q.area - p.area);
  return out.slice(0, max);
}

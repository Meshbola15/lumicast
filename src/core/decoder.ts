// Camera image -> packets.

import { binarize, findFinders, pickQuads, toGray, toGrayHalf, type Finder } from './detect.ts';
import { homography, project, type Mat3, type Pt } from './homography.ts';
import {
  CORNER,
  FINDER,
  configKey,
  decodeFormat,
  finderCenters,
  formatCenters,
  getLayout,
  orientCenters,
  type FrameConfig,
  type Layout,
} from './layout.ts';
import { decodePacket, type Packet } from './packet.ts';

export interface ImageLike {
  data: Uint8ClampedArray | Uint8Array;
  width: number;
  height: number;
}

export interface DecodeResult {
  found: boolean;
  /** Finder centres TL TR BR BL in image pixels (when found). */
  quad?: Pt[];
  candidates: number;
  /** Downscale factor used for finder detection. */
  scale?: number;
  cfg?: FrameConfig;
  module?: number;
  packets: Packet[];
  blocksOk: number;
  blocksBad: number;
  /** Mean calibration colour per palette entry, as seen by the camera. */
  palette?: [number, number, number][];
  /** Mean ratio (nearest distance / second-nearest distance); lower = cleaner. */
  ambiguity?: number;
  ms: { prep: number; detect: number; sample: number; total: number };
  reason?: string;
}

export interface DecoderState {
  gray?: Uint8Array;
  bin?: Uint8Array;
  integral?: Uint32Array;
  lastCfg?: FrameConfig;
  lastQuad?: Pt[];
  lastModule?: number;
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** Mean luminance around (x,y), read straight from the RGBA frame. */
function sampleGray(d: Uint8ClampedArray | Uint8Array, w: number, h: number, x: number, y: number, r: number): number {
  const cx = Math.floor(x);
  const cy = Math.floor(y);
  let sum = 0;
  let n = 0;
  for (let yy = cy - r; yy <= cy + r; yy++) {
    if (yy < 0 || yy >= h) continue;
    for (let xx = cx - r; xx <= cx + r; xx++) {
      if (xx < 0 || xx >= w) continue;
      const p = (yy * w + xx) * 4;
      sum += (d[p] * 77 + d[p + 1] * 150 + d[p + 2] * 29) >> 8;
      n++;
    }
  }
  return n ? sum / n : 128;
}

function sampleRGB(d: Uint8ClampedArray | Uint8Array, w: number, h: number, x: number, y: number, r: number, out: Float32Array, o: number): void {
  const cx = Math.floor(x);
  const cy = Math.floor(y);
  let R = 0;
  let G = 0;
  let B = 0;
  let n = 0;
  for (let yy = cy - r; yy <= cy + r; yy++) {
    if (yy < 0 || yy >= h) continue;
    for (let xx = cx - r; xx <= cx + r; xx++) {
      if (xx < 0 || xx >= w) continue;
      const p = (yy * w + xx) * 4;
      R += d[p];
      G += d[p + 1];
      B += d[p + 2];
      n++;
    }
  }
  n = n || 1;
  out[o] = R / n;
  out[o + 1] = G / n;
  out[o + 2] = B / n;
}

/** Map grid coords to image through the finder-centre homography for a given (w,h). */
function gridMapper(pts: Pt[], w: number, h: number): Mat3 | null {
  return homography(finderCenters(w, h), pts);
}

interface Hypothesis {
  pts: Pt[];
  w: number;
  h: number;
}

function estimateDims(pts: Pt[], module: number): [number, number] {
  const d = (a: Pt, b: Pt) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const top = (d(pts[0], pts[1]) + d(pts[3], pts[2])) / 2;
  const side = (d(pts[0], pts[3]) + d(pts[1], pts[2])) / 2;
  return [top / module + FINDER, side / module + FINDER];
}

/** Local black / white luminance references around each finder. */
function finderRefs(g: Uint8ClampedArray | Uint8Array, iw: number, ih: number, H: Mat3, w: number, h: number, r: number): { black: number[]; white: number[] } {
  const black: number[] = [];
  const white: number[] = [];
  for (const [fx, fy] of finderCenters(w, h)) {
    const [bx, by] = project(H, fx, fy);
    black.push(sampleGray(g, iw, ih, bx, by, r));
    let s = 0;
    for (const [ox, oy] of [[-2, 0], [2, 0], [0, -2], [0, 2]]) {
      const [x, y] = project(H, fx + ox, fy + oy);
      s += sampleGray(g, iw, ih, x, y, r);
    }
    white.push(s / 4);
  }
  return { black, white };
}

function readFormat(g: Uint8ClampedArray | Uint8Array, iw: number, ih: number, H: Mat3, w: number, h: number, r: number): FrameConfig | null {
  const { black, white } = finderRefs(g, iw, ih, H, w, h, r);
  const bits = new Uint8Array(32);
  formatCenters(w, h).forEach(([x, y], i) => {
    const c = i >> 3;
    const [px, py] = project(H, x, y);
    bits[i] = sampleGray(g, iw, ih, px, py, r) < (black[c] + white[c]) / 2 ? 1 : 0;
  });
  return decodeFormat(bits);
}

/** Darkness of the TL orientation block relative to the other three corners. */
function orientScore(g: Uint8ClampedArray | Uint8Array, iw: number, ih: number, H: Mat3, w: number, h: number, r: number): number {
  const { black, white } = finderRefs(g, iw, ih, H, w, h, r);
  const dark = orientCenters(w, h).map(([x, y], c) => {
    const [px, py] = project(H, x, y);
    const v = sampleGray(g, iw, ih, px, py, r);
    return (white[c] - v) / Math.max(10, white[c] - black[c]);
  });
  return dark[0] - Math.max(dark[1], dark[2], dark[3]);
}

/** Find orientation + config for a quad of finder centres (clockwise order). */
function resolveQuad(g: Uint8ClampedArray | Uint8Array, iw: number, ih: number, ordered: Pt[], module: number, hint?: FrameConfig): { pts: Pt[]; cfg: FrameConfig; H: Mat3 } | null {
  const r = module >= 5 ? 1 : 0;
  let best: { score: number; pts: Pt[] } | null = null;
  for (let rot = 0; rot < 4; rot++) {
    for (const mirror of [false, true]) {
      let pts = [0, 1, 2, 3].map((i) => ordered[(i + rot) % 4]);
      if (mirror) pts = [pts[0], pts[3], pts[2], pts[1]];
      const [w, h] = estimateDims(pts, module);
      const Hg = gridMapper(pts, w, h);
      if (!Hg) continue;
      const score = orientScore(g, iw, ih, Hg, w, h, r);
      if (!best || score > best.score) best = { score, pts };
    }
  }
  if (!best || best.score < 0.25) return null;
  // The orientation fixes TL; try both windings for the format.
  const tl = best.pts;
  const tries: Hypothesis[] = [];
  const windings = [tl, [tl[0], tl[3], tl[2], tl[1]]];
  for (const pts of windings) {
    if (hint) tries.push({ pts, w: hint.w, h: hint.h });
    const [ew, eh] = estimateDims(pts, module);
    for (const s of [1, 0.94, 1.06, 0.88, 1.12]) tries.push({ pts, w: ew * s, h: eh * s });
  }
  for (const t of tries) {
    const Hg = gridMapper(t.pts, t.w, t.h);
    if (!Hg) continue;
    const cfg = readFormat(g, iw, ih, Hg, t.w, t.h, r);
    if (!cfg) continue;
    // re-read with the exact grid size and require agreement
    const He = gridMapper(t.pts, cfg.w, cfg.h);
    if (!He) continue;
    const cfg2 = readFormat(g, iw, ih, He, cfg.w, cfg.h, r);
    if (!cfg2 || configKey(cfg2) !== configKey(cfg)) continue;
    return { pts: t.pts, cfg, H: He };
  }
  return null;
}

/** Sample the calibration rows and classify every data cell. */
function readCells(img: ImageLike, H: Mat3, L: Layout, module: number): { values: Uint8Array; palette: [number, number, number][]; ambiguity: number } {
  const { data, width: iw, height: ih } = img;
  const { w, h } = L.cfg;
  const n = L.n;
  const S = L.calSegments;
  const r = Math.min(2, Math.floor(module * 0.18));
  const tmp = new Float32Array(3);
  // raw refs [row][seg][color][rgb]
  const raw = [new Float32Array(S * n * 3), new Float32Array(S * n * 3)];
  const rows = [L.calTopY, L.calBottomY];
  for (let row = 0; row < 2; row++)
    for (let k = 0; k < S; k++)
      for (let c = 0; c < n; c++) {
        const x = CORNER + k * n + c + 0.5;
        const [px, py] = project(H, x, rows[row]);
        sampleRGB(data, iw, ih, px, py, r, raw[row], (k * n + c) * 3);
      }
  // smooth over neighbouring segments
  const ref = [new Float32Array(S * n * 3), new Float32Array(S * n * 3)];
  for (let row = 0; row < 2; row++)
    for (let k = 0; k < S; k++)
      for (let c = 0; c < n; c++)
        for (let ch = 0; ch < 3; ch++) {
          let s = 0;
          let m = 0;
          for (let kk = Math.max(0, k - 1); kk <= Math.min(S - 1, k + 1); kk++) {
            s += raw[row][(kk * n + c) * 3 + ch];
            m++;
          }
          ref[row][(k * n + c) * 3 + ch] = s / m;
        }
  const palette: [number, number, number][] = [];
  for (let c = 0; c < n; c++) {
    const p: [number, number, number] = [0, 0, 0];
    for (let row = 0; row < 2; row++)
      for (let k = 0; k < S; k++) for (let ch = 0; ch < 3; ch++) p[ch] += raw[row][(k * n + c) * 3 + ch] / (2 * S);
    palette.push(p.map(Math.round) as [number, number, number]);
  }

  const used = L.numBlocks * L.cellsPerBlock;
  const values = new Uint8Array(used);
  const local = new Float32Array(n * 3);
  let ambSum = 0;
  for (let s = 0; s < used; s++) {
    const cell = L.dataOrder[s];
    const x = cell % w;
    const y = (cell - x) / w;
    const [px, py] = project(H, x + 0.5, y + 0.5);
    sampleRGB(data, iw, ih, px, py, r, tmp, 0);
    const k = Math.max(0, Math.min(S - 1, Math.floor((x - CORNER) / n)));
    const t = Math.max(0, Math.min(1, (y + 0.5 - L.calTopY) / (L.calBottomY - L.calTopY)));
    const top = ref[0];
    const bot = ref[1];
    for (let i = 0; i < n * 3; i++) local[i] = top[k * n * 3 + i] * (1 - t) + bot[k * n * 3 + i] * t;
    let best = 0;
    let bd = Infinity;
    let second = Infinity;
    for (let c = 0; c < n; c++) {
      const dr = tmp[0] - local[c * 3];
      const dg = tmp[1] - local[c * 3 + 1];
      const db = tmp[2] - local[c * 3 + 2];
      const dd = dr * dr + dg * dg + db * db;
      if (dd < bd) {
        second = bd;
        bd = dd;
        best = c;
      } else if (dd < second) second = dd;
    }
    ambSum += Math.sqrt(bd / (second || 1));
    values[s] = best ^ L.whiten[s];
  }
  void h;
  return { values, palette, ambiguity: ambSum / used };
}

function valuesToBlocks(values: Uint8Array, L: Layout): Uint8Array[] {
  const bpc = L.cfg.bpc;
  const out: Uint8Array[] = [];
  for (let b = 0; b < L.numBlocks; b++) {
    const bytes = new Uint8Array(L.blockBytes);
    const nbits = L.blockBytes * 8;
    let bit = 0;
    const base = b * L.cellsPerBlock;
    for (let j = 0; j < L.cellsPerBlock && bit < nbits; j++) {
      const v = values[base + j];
      for (let t = bpc - 1; t >= 0 && bit < nbits; t--, bit++) if ((v >> t) & 1) bytes[bit >> 3] |= 1 << (7 - (bit & 7));
    }
    out.push(bytes);
  }
  return out;
}

export function decodeFrame(img: ImageLike, state: DecoderState = {}): DecodeResult {
  const t0 = now();
  const { width: iw, height: ih } = img;
  // Detect finders on a 2x-downscaled image when cells are big enough (4x less work).
  const scale = state.lastModule && state.lastModule >= 9 ? 2 : 1;
  const dw = Math.floor(iw / scale);
  const dh = Math.floor(ih / scale);
  state.gray = scale === 1 ? toGray(img.data, iw, ih, state.gray) : toGrayHalf(img.data, iw, dw, dh, state.gray);
  state.integral = state.integral && state.integral.length >= (dw + 1) * (dh + 1) ? state.integral : new Uint32Array((dw + 1) * (dh + 1));
  state.bin = binarize(state.gray, dw, dh, state.bin, state.integral);
  const t1 = now();
  const res: DecodeResult = { found: false, candidates: 0, packets: [], blocksOk: 0, blocksBad: 0, scale, ms: { prep: t1 - t0, detect: 0, sample: 0, total: 0 } };

  const rowStep = dh > 900 ? 2 : 1;
  const finders: Finder[] = findFinders(state.bin, dw, dh, rowStep);
  if (scale !== 1)
    for (const f of finders) {
      f.x *= scale;
      f.y *= scale;
      f.module *= scale;
    }
  res.candidates = finders.length;
  const quads = pickQuads(finders, 3);
  let resolved: { pts: Pt[]; cfg: FrameConfig; H: Mat3 } | null = null;
  let module = 0;
  for (const q of quads) {
    resolved = resolveQuad(img.data, iw, ih, q.pts, q.module, state.lastCfg);
    if (resolved) {
      module = q.module;
      break;
    }
  }
  const t2 = now();
  res.ms.detect = t2 - t1;
  if (!resolved) {
    state.lastModule = undefined; // retry at full resolution next frame
    res.reason = quads.length ? 'format unreadable' : finders.length < 4 ? `only ${finders.length} finders` : 'no plausible quad';
    if (quads.length) res.quad = quads[0].pts;
    res.ms.total = t2 - t0;
    return res;
  }
  res.found = true;
  res.quad = resolved.pts;
  res.cfg = resolved.cfg;
  res.module = module;
  state.lastCfg = resolved.cfg;
  state.lastQuad = resolved.pts;
  state.lastModule = module;

  const L = getLayout(resolved.cfg);
  const { values, palette, ambiguity } = readCells(img, resolved.H, L, module);
  res.palette = palette;
  res.ambiguity = ambiguity;
  for (const bytes of valuesToBlocks(values, L)) {
    const p = decodePacket(bytes, L.payloadBytes);
    if (p) {
      res.packets.push(p);
      res.blocksOk++;
    } else res.blocksBad++;
  }
  const t3 = now();
  res.ms.sample = t3 - t2;
  res.ms.total = t3 - t0;
  return res;
}

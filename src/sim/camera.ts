// A crude software "phone camera" looking at the sender's screen.
// Renders a frame (cells) through a perspective transform with supersampling,
// then applies blur, a colour cast / gamma, sensor noise and optional tearing.

import { invert, homography, project, type Pt } from '../core/homography.ts';
import { BLACK, QUIET, WHITE, type FrameConfig } from '../core/layout.ts';
import type { RGB } from '../core/encoder.ts';
import { mulberry32 } from '../core/util.ts';

export interface CameraOptions {
  width: number;
  height: number;
  /** Where the outer corners of the white-margined code (TL TR BR BL) land in the image. */
  corners: Pt[];
  /** Box blur radius in pixels (0 = sharp). */
  blur?: number;
  /** Gaussian noise sigma (0..255 units). */
  noise?: number;
  /** Per-channel gain (white balance) and black level. */
  gain?: RGB;
  black?: number;
  /** Display/camera gamma applied to the signal. */
  gamma?: number;
  /** Colour crosstalk 0..1 (desaturation). */
  desat?: number;
  /** Linear brightness falloff from centre (vignetting) 0..1. */
  vignette?: number;
  seed?: number;
}

export interface Image {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export function render(cells: Uint8Array, cfg: FrameConfig, palette: RGB[], o: CameraOptions): Image {
  const { width: W, height: H } = o;
  const gw = cfg.w;
  const gh = cfg.h;
  const q = QUIET;
  // scene coords: grid cells, with the quiet margin from -q..gw+q
  const Hs = homography([[-q, -q], [gw + q, -q], [gw + q, gh + q], [-q, gh + q]], o.corners)!;
  const Hi = invert(Hs);
  const lin = new Float32Array(W * H * 3);
  const ss = [0.25, 0.75];
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (const sy of ss)
        for (const sx of ss) {
          const [u, v] = project(Hi, x + sx, y + sy);
          let c: RGB;
          if (u < -q - 1 || v < -q - 1 || u >= gw + q + 1 || v >= gh + q + 1) c = [25, 22, 20]; // bezel / room
          else if (u < 0 || v < 0 || u >= gw || v >= gh) c = [255, 255, 255];
          else {
            const val = cells[Math.floor(v) * gw + Math.floor(u)];
            c = val === BLACK ? [0, 0, 0] : val === WHITE ? [255, 255, 255] : palette[val];
          }
          r += c[0];
          g += c[1];
          b += c[2];
        }
      const i = (y * W + x) * 3;
      lin[i] = r / 4;
      lin[i + 1] = g / 4;
      lin[i + 2] = b / 4;
    }
  let buf: Float32Array = lin;
  const br = o.blur ?? 0;
  if (br > 0) buf = boxBlur(boxBlur(buf, W, H, br), W, H, br);
  const gain = o.gain ?? [1, 1, 1];
  const blk = o.black ?? 0;
  const gamma = o.gamma ?? 1;
  const desat = o.desat ?? 0;
  const vig = o.vignette ?? 0;
  const noise = o.noise ?? 0;
  const rnd = mulberry32(o.seed ?? 1);
  const gauss = () => {
    const u = Math.max(1e-9, rnd());
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd());
  };
  const out = new Uint8ClampedArray(W * H * 4);
  const cx = W / 2;
  const cy = H / 2;
  const rmax = Math.hypot(cx, cy);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 3;
      const v = 1 - (vig * Math.hypot(x - cx, y - cy)) / rmax;
      let r = buf[i] / 255;
      let g = buf[i + 1] / 255;
      let b = buf[i + 2] / 255;
      const m = (r + g + b) / 3;
      r = r + (m - r) * desat;
      g = g + (m - g) * desat;
      b = b + (m - b) * desat;
      const px = [r * gain[0], g * gain[1], b * gain[2]].map((c) => 255 * (blk / 255 + (1 - blk / 255) * Math.pow(Math.max(0, c * v), gamma)) + noise * gauss());
      const o4 = (y * W + x) * 4;
      out[o4] = px[0];
      out[o4 + 1] = px[1];
      out[o4 + 2] = px[2];
      out[o4 + 3] = 255;
    }
  return { data: out, width: W, height: H };
}

function boxBlur(src: Float32Array, W: number, H: number, r: number): Float32Array<ArrayBuffer> {
  const tmp = new Float32Array(src.length);
  const out = new Float32Array(src.length);
  const n = 2 * r + 1;
  for (let y = 0; y < H; y++)
    for (let c = 0; c < 3; c++) {
      let s = 0;
      for (let k = -r; k <= r; k++) s += src[(y * W + Math.min(W - 1, Math.max(0, k))) * 3 + c];
      for (let x = 0; x < W; x++) {
        tmp[(y * W + x) * 3 + c] = s / n;
        const add = Math.min(W - 1, x + r + 1);
        const sub = Math.max(0, x - r);
        s += src[(y * W + add) * 3 + c] - src[(y * W + sub) * 3 + c];
      }
    }
  for (let x = 0; x < W; x++)
    for (let c = 0; c < 3; c++) {
      let s = 0;
      for (let k = -r; k <= r; k++) s += tmp[(Math.min(H - 1, Math.max(0, k)) * W + x) * 3 + c];
      for (let y = 0; y < H; y++) {
        out[(y * W + x) * 3 + c] = s / n;
        const add = Math.min(H - 1, y + r + 1);
        const sub = Math.max(0, y - r);
        s += tmp[(add * W + x) * 3 + c] - tmp[(sub * W + x) * 3 + c];
      }
    }
  return out;
}

/** Combine two captures: rows [0, splitY) from a, the rest from b (rolling-shutter tear). */
export function tear(a: Image, b: Image, splitY: number): Image {
  const out = new Uint8ClampedArray(a.data);
  out.set(b.data.subarray(splitY * a.width * 4), splitY * a.width * 4);
  return { data: out, width: a.width, height: a.height };
}

/** Corners for a code filling `fill` of the image, with a perspective skew and rotation. */
export function viewCorners(W: number, H: number, cfg: FrameConfig, opts: { fill?: number; skew?: number; rotate?: number; aspect?: number } = {}): Pt[] {
  const fill = opts.fill ?? 0.8;
  const tw = cfg.w + 2 * QUIET;
  const th = cfg.h + 2 * QUIET;
  const rot = opts.rotate ?? 0; // degrees
  const swap = Math.abs(((rot % 180) + 180) % 180 - 90) < 45;
  const aw = swap ? th : tw;
  const ah = swap ? tw : th;
  const s = Math.min((W * fill) / aw, (H * fill) / ah);
  const hw = (tw * s) / 2;
  const hh = (th * s) / 2;
  const skew = opts.skew ?? 0;
  // trapezoid in local frame (top edge narrower by skew)
  const local: Pt[] = [[-hw * (1 - skew), -hh], [hw * (1 - skew), -hh], [hw, hh], [-hw, hh]];
  const a = (rot * Math.PI) / 180;
  const c = Math.cos(a);
  const sn = Math.sin(a);
  return local.map(([x, y]) => [W / 2 + x * c - y * sn, H / 2 + x * sn + y * c] as Pt);
}

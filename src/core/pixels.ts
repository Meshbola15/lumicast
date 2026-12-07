// Pixel sources the decoder can read from: RGBA images (canvas / tests) and raw
// camera YUV frames (WebCodecs VideoFrame.copyTo). The decoder only needs a luma
// image for finder detection plus colour/grey samples at a few thousand points.

export interface PixelSource {
  readonly width: number;
  readonly height: number;
  /** Luma at full (scale 1) or half (scale 2, 2x2 average) resolution. */
  luma(scale: 1 | 2, out?: Uint8Array): Uint8Array;
  /** Mean grey level in a (2r+1)^2 window. */
  gray(x: number, y: number, r: number): number;
  /** Mean RGB in a (2r+1)^2 window, written to out[o..o+2]. */
  rgb(x: number, y: number, r: number, out: Float32Array, o: number): void;
}

export interface ImageLike {
  data: Uint8ClampedArray | Uint8Array;
  width: number;
  height: number;
}

export function isPixelSource(x: unknown): x is PixelSource {
  return typeof (x as PixelSource).rgb === 'function';
}

function alloc(out: Uint8Array | undefined, n: number): Uint8Array {
  return out && out.length >= n ? out : new Uint8Array(n);
}

/** RGBA (or BGRA with bgr=true) pixels with an optional row stride in bytes. */
export function rgbaSource(img: ImageLike, opts: { stride?: number; bgr?: boolean } = {}): PixelSource {
  const { data: d, width: w, height: h } = img;
  const stride = opts.stride ?? w * 4;
  const ri = opts.bgr ? 2 : 0;
  const bi = opts.bgr ? 0 : 2;
  return {
    width: w,
    height: h,
    luma(scale, out) {
      if (scale === 1) {
        const g = alloc(out, w * h);
        for (let y = 0; y < h; y++) {
          let o = y * stride;
          const row = y * w;
          for (let x = 0; x < w; x++, o += 4) g[row + x] = (d[o + ri] * 77 + d[o + 1] * 150 + d[o + bi] * 29) >> 8;
        }
        return g;
      }
      const dw = w >> 1;
      const dh = h >> 1;
      const g = alloc(out, dw * dh);
      for (let y = 0; y < dh; y++) {
        const r0 = 2 * y * stride;
        const r1 = r0 + stride;
        for (let x = 0; x < dw; x++) {
          const a = r0 + x * 8;
          const b = r1 + x * 8;
          const R = d[a + ri] + d[a + 4 + ri] + d[b + ri] + d[b + 4 + ri];
          const G = d[a + 1] + d[a + 5] + d[b + 1] + d[b + 5];
          const B = d[a + bi] + d[a + 4 + bi] + d[b + bi] + d[b + 4 + bi];
          g[y * dw + x] = (R * 77 + G * 150 + B * 29) >> 10;
        }
      }
      return g;
    },
    gray(x, y, r) {
      const cx = Math.floor(x);
      const cy = Math.floor(y);
      let sum = 0;
      let n = 0;
      for (let yy = cy - r; yy <= cy + r; yy++) {
        if (yy < 0 || yy >= h) continue;
        for (let xx = cx - r; xx <= cx + r; xx++) {
          if (xx < 0 || xx >= w) continue;
          const p = yy * stride + xx * 4;
          sum += (d[p + ri] * 77 + d[p + 1] * 150 + d[p + bi] * 29) >> 8;
          n++;
        }
      }
      return n ? sum / n : 128;
    },
    rgb(x, y, r, out, o) {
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
          const p = yy * stride + xx * 4;
          R += d[p + ri];
          G += d[p + 1];
          B += d[p + bi];
          n++;
        }
      }
      n = n || 1;
      out[o] = R / n;
      out[o + 1] = G / n;
      out[o + 2] = B / n;
    },
  };
}

export interface YuvPlanes {
  width: number;
  height: number;
  y: Uint8Array;
  yOffset: number;
  yStride: number;
  /** Chroma: U and V samples at u[uOffset + cy*uvStride + cx*step] (step 2 for NV12). */
  u: Uint8Array;
  uOffset: number;
  v: Uint8Array;
  vOffset: number;
  uvStride: number;
  step: number;
}

/** 4:2:0 YUV (I420 or NV12). Colours are converted (BT.601) only where sampled. */
export function yuvSource(p: YuvPlanes): PixelSource {
  const { width: w, height: h, y: Y, yOffset: yo, yStride: ys } = p;
  const lumaAt = (x: number, y: number) => Y[yo + y * ys + x];
  return {
    width: w,
    height: h,
    luma(scale, out) {
      if (scale === 1) {
        const g = alloc(out, w * h);
        if (ys === w && yo === 0) g.set(Y.subarray(0, w * h));
        else for (let y = 0; y < h; y++) g.set(Y.subarray(yo + y * ys, yo + y * ys + w), y * w);
        return g;
      }
      const dw = w >> 1;
      const dh = h >> 1;
      const g = alloc(out, dw * dh);
      for (let y = 0; y < dh; y++) {
        const r0 = yo + 2 * y * ys;
        const r1 = r0 + ys;
        for (let x = 0; x < dw; x++) g[y * dw + x] = (Y[r0 + 2 * x] + Y[r0 + 2 * x + 1] + Y[r1 + 2 * x] + Y[r1 + 2 * x + 1]) >> 2;
      }
      return g;
    },
    gray(x, y, r) {
      const cx = Math.floor(x);
      const cy = Math.floor(y);
      let sum = 0;
      let n = 0;
      for (let yy = cy - r; yy <= cy + r; yy++) {
        if (yy < 0 || yy >= h) continue;
        for (let xx = cx - r; xx <= cx + r; xx++) {
          if (xx < 0 || xx >= w) continue;
          sum += lumaAt(xx, yy);
          n++;
        }
      }
      return n ? sum / n : 128;
    },
    rgb(x, y, r, out, o) {
      const cx = Math.floor(x);
      const cy = Math.floor(y);
      let sy = 0;
      let su = 0;
      let sv = 0;
      let n = 0;
      for (let yy = cy - r; yy <= cy + r; yy++) {
        if (yy < 0 || yy >= h) continue;
        for (let xx = cx - r; xx <= cx + r; xx++) {
          if (xx < 0 || xx >= w) continue;
          sy += lumaAt(xx, yy);
          const c = (yy >> 1) * p.uvStride + (xx >> 1) * p.step;
          su += p.u[p.uOffset + c];
          sv += p.v[p.vOffset + c];
          n++;
        }
      }
      n = n || 1;
      const Yv = sy / n;
      const U = su / n - 128;
      const V = sv / n - 128;
      out[o] = Yv + 1.402 * V;
      out[o + 1] = Yv - 0.344 * U - 0.714 * V;
      out[o + 2] = Yv + 1.772 * U;
    },
  };
}

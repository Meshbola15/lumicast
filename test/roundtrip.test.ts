import { describe, expect, it } from 'vitest';
import { FrameEncoder, PALETTES } from '../src/core/encoder.ts';
import { decodeFrame, type DecoderState } from '../src/core/decoder.ts';
import type { FrameConfig } from '../src/core/layout.ts';
import { TransferReceiver } from '../src/core/session.ts';
import { mulberry32, sha256 } from '../src/core/util.ts';
import { render, tear, viewCorners, type CameraOptions } from '../src/sim/camera.ts';

const BASE: FrameConfig = { w: 96, h: 54, bpc: 2, tileCols: 4, tileRows: 3, ecc: 0 };

async function makeFile(size: number, seed = 7) {
  const rnd = mulberry32(seed);
  const bytes = new Uint8Array(size).map(() => (rnd() * 256) | 0);
  return { bytes, meta: { size, sha256: await sha256(bytes), name: 'photo.png' } };
}

interface Scenario {
  cfg?: FrameConfig;
  palette?: keyof typeof PALETTES;
  cam?: Partial<CameraOptions>;
  view?: Parameters<typeof viewCorners>[3];
  size?: number;
  width?: number;
  height?: number;
}

async function transfer(s: Scenario, maxFrames = 200) {
  const cfg = s.cfg ?? BASE;
  const pal = PALETTES[s.palette ?? (cfg.bpc === 3 ? 'cube' : 'cmyk')].colors;
  const file = await makeFile(s.size ?? 3000);
  const enc = new FrameEncoder(file, cfg, 0x1234);
  const W = s.width ?? 1280;
  const H = s.height ?? 720;
  const rx = new TransferReceiver();
  const st: DecoderState = {};
  let frames = 0;
  let ok = 0;
  let bad = 0;
  while (!rx.complete && frames < maxFrames) {
    const cells = enc.next();
    const img = render(cells, cfg, pal, { width: W, height: H, corners: viewCorners(W, H, cfg, s.view), seed: frames + 1, ...s.cam });
    const r = decodeFrame(img, st);
    frames++;
    ok += r.blocksOk;
    bad += r.blocksBad;
    for (const p of r.packets) rx.add(p);
    rx.solve();
  }
  const res = rx.complete ? await rx.finish() : null;
  return { frames, ok, bad, res, k: enc.k };
}

describe('screen -> camera round trip (software)', () => {
  it('clean, head-on', async () => {
    const t = await transfer({});
    expect(t.res?.verified).toBe(true);
    expect(t.bad).toBe(0);
  });

  it('blur + noise + colour cast + perspective skew', async () => {
    const t = await transfer({
      cam: { blur: 1, noise: 6, gain: [1.0, 0.85, 0.7], black: 20, gamma: 1.4, desat: 0.25, vignette: 0.3 },
      view: { skew: 0.12, rotate: 4, fill: 0.85 },
    });
    console.log('degraded', t);
    expect(t.res?.verified).toBe(true);
    expect(t.ok / (t.ok + t.bad)).toBeGreaterThan(0.8);
  });

  it('phone held in portrait (code rotated 90°)', async () => {
    const t = await transfer({ view: { rotate: 90, fill: 0.95 }, width: 720, height: 1280, cam: { blur: 1, noise: 3 } });
    expect(t.res?.verified).toBe(true);
  });

  it('upside down, 8 colours', async () => {
    const t = await transfer({ cfg: { ...BASE, bpc: 3 }, view: { rotate: 180 }, cam: { noise: 3 } });
    expect(t.res?.verified).toBe(true);
  });

  it('torn frames still yield their intact blocks and never a bad packet', async () => {
    const cfg = BASE;
    const pal = PALETTES.cmyk.colors;
    const file = await makeFile(5000);
    const enc = new FrameEncoder(file, cfg, 0x42);
    const corners = viewCorners(1280, 720, cfg);
    const a = render(enc.next(), cfg, pal, { width: 1280, height: 720, corners });
    const b = render(enc.next(), cfg, pal, { width: 1280, height: 720, corners });
    const r = decodeFrame(tear(a, b, 360));
    expect(r.found).toBe(true);
    expect(r.blocksOk).toBeGreaterThan(0);
    expect(r.blocksBad).toBeGreaterThan(0);
    // every packet that passed CRC is genuine: re-encoding it must match the encoder
    const rx = new TransferReceiver();
    for (const p of r.packets) expect(rx.add(p)).not.toBe('ignored');
    console.log(`torn: ok=${r.blocksOk} bad=${r.blocksBad}`);
  });

  it('dropped frames: receiver joins late and misses half the frames', async () => {
    const cfg = BASE;
    const pal = PALETTES.cmyk.colors;
    const file = await makeFile(8000);
    const enc = new FrameEncoder(file, cfg, 0x99);
    for (let i = 0; i < 37; i++) enc.next(); // joined late
    const rx = new TransferReceiver();
    const corners = viewCorners(960, 540, cfg);
    let frames = 0;
    while (!rx.complete && frames < 400) {
      const cells = enc.next();
      frames++;
      if (frames % 2) continue;
      const r = decodeFrame(render(cells, cfg, pal, { width: 960, height: 540, corners, noise: 2 }));
      for (const p of r.packets) rx.add(p);
      rx.solve();
    }
    const res = await rx.finish();
    expect(res.verified).toBe(true);
    expect([...res.bytes]).toEqual([...file.bytes]);
  });
});

describe('camera YUV frames (WebCodecs path)', () => {
  it('decodes from NV12 and I420 planes like a real camera delivers them', async () => {
    const { yuvSource } = await import('../src/core/pixels.ts');
    const cfg = BASE;
    const file = await makeFile(4000);
    const enc = new FrameEncoder(file, cfg, 0x55);
    const W = 1280;
    const H = 720;
    const img = render(enc.next(), cfg, PALETTES.cmyk.colors, { width: W, height: H, corners: viewCorners(W, H, cfg, { skew: 0.05 }), blur: 1, noise: 3 });
    const d = img.data;
    // stride padding as hardware often adds
    const ys = W + 64;
    const Y = new Uint8Array(ys * H);
    const cw = W / 2;
    const ch = H / 2;
    const U = new Uint8Array(cw * ch);
    const V = new Uint8Array(cw * ch);
    for (let y = 0; y < H; y++)
      for (let x = 0; x < W; x++) {
        const p = (y * W + x) * 4;
        Y[y * ys + x] = Math.round(0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2]);
      }
    for (let y = 0; y < ch; y++)
      for (let x = 0; x < cw; x++) {
        const p = (2 * y * W + 2 * x) * 4;
        U[y * cw + x] = Math.max(0, Math.min(255, Math.round(-0.1687 * d[p] - 0.3313 * d[p + 1] + 0.5 * d[p + 2] + 128)));
        V[y * cw + x] = Math.max(0, Math.min(255, Math.round(0.5 * d[p] - 0.4187 * d[p + 1] - 0.0813 * d[p + 2] + 128)));
      }
    const i420 = yuvSource({ width: W, height: H, y: Y, yOffset: 0, yStride: ys, u: U, uOffset: 0, v: V, vOffset: 0, uvStride: cw, step: 1 });
    const uv = new Uint8Array(cw * ch * 2);
    for (let i = 0; i < cw * ch; i++) {
      uv[2 * i] = U[i];
      uv[2 * i + 1] = V[i];
    }
    const nv12 = yuvSource({ width: W, height: H, y: Y, yOffset: 0, yStride: ys, u: uv, uOffset: 0, v: uv, vOffset: 1, uvStride: cw * 2, step: 2 });
    for (const src of [i420, nv12]) {
      const r = decodeFrame(src);
      expect(r.found).toBe(true);
      expect(r.blocksBad).toBe(0);
      expect(r.blocksOk).toBe(12);
    }
  });
});

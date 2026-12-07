// Film the code with the simulated camera and write a Y4M video for Chromium's fake webcam.
import { openSync, writeSync, closeSync } from 'node:fs';
import { FrameEncoder, PALETTES } from '../../src/core/encoder.ts';
import { sha256 } from '../../src/core/util.ts';
import { render, viewCorners } from '../../src/sim/camera.ts';
const W = 960, H = 540;
const cfg = { w: 96, h: 54, bpc: 2, tileCols: 4, tileRows: 3, ecc: 0 };
const bytes = new Uint8Array(3000).map((_, i) => (i * 97 + 13) & 255);

const enc = new FrameEncoder({ bytes, meta: { size: bytes.length, sha256: await sha256(bytes), name: 'test.bin' } }, cfg, 0x7777);
const fd = openSync(new URL('./code.y4m', import.meta.url), 'w');
writeSync(fd, `YUV4MPEG2 W${W} H${H} F30:1 Ip A1:1 C420jpeg\n`);
const corners = viewCorners(W, H, cfg, { fill: 0.85, skew: 0.05, rotate: 2 });
for (let f = 0; f < 30; f++) {
  const img = render(enc.next(), cfg, PALETTES.cmyk.colors, { width: W, height: H, corners, blur: 1, noise: 3, seed: f + 1 });
  const d = img.data;
  const Y = Buffer.alloc(W * H), U = Buffer.alloc(W * H / 4), V = Buffer.alloc(W * H / 4);
  for (let i = 0; i < W * H; i++) Y[i] = Math.round(0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]);
  for (let y = 0; y < H / 2; y++) for (let x = 0; x < W / 2; x++) {
    let r = 0, g = 0, b = 0;
    for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) { const p = ((2 * y + dy) * W + 2 * x + dx) * 4; r += d[p]; g += d[p + 1]; b += d[p + 2]; }
    r /= 4; g /= 4; b /= 4;
    U[y * W / 2 + x] = Math.max(0, Math.min(255, Math.round(-0.1687 * r - 0.3313 * g + 0.5 * b + 128)));
    V[y * W / 2 + x] = Math.max(0, Math.min(255, Math.round(0.5 * r - 0.4187 * g - 0.0813 * b + 128)));
  }
  for (let rep = 0; rep < 2; rep++) { writeSync(fd, 'FRAME\n'); writeSync(fd, Y); writeSync(fd, U); writeSync(fd, V); }
}
closeSync(fd);
console.log('wrote code.y4m');

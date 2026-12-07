// Tuning bench: how reliably do frames decode as the code shrinks in the
// camera image and the image degrades?  Run: npm run sim [-- quick]
import { FrameEncoder, PALETTES } from '../src/core/encoder.ts';
import { decodeFrame } from '../src/core/decoder.ts';
import { QUIET, type FrameConfig } from '../src/core/layout.ts';
import { sha256 } from '../src/core/util.ts';
import { render, viewCorners } from '../src/sim/camera.ts';

const quick = process.argv.includes('quick');
const W = 1920;
const H = 1080;

const grids: [number, number][] = quick ? [[96, 54]] : [[96, 54], [128, 72], [160, 90]];
const palettes = ['cmyk', 'rgbw', 'cube'] as const;
const cellPx = quick ? [8, 5] : [12, 8, 6, 5, 4, 3];
const conditions = [
  { name: 'clean', cam: { noise: 2 } },
  { name: 'typical', cam: { blur: 1, noise: 5, gain: [1, 0.9, 0.8] as [number, number, number], black: 15, gamma: 1.3, desat: 0.2, vignette: 0.25 } },
  { name: 'rough', cam: { blur: 2, noise: 9, gain: [1, 0.85, 0.7] as [number, number, number], black: 30, gamma: 1.6, desat: 0.35, vignette: 0.4 } },
];

const bytes = new Uint8Array(20000).map((_, i) => (i * 131) & 255);
const meta = { size: bytes.length, sha256: await sha256(bytes), name: 'x.bin' };

console.log('grid      colours  cell  condition  lock  blocks-ok  ambiguity  ms/frame  payload/frame');
for (const [gw, gh] of grids)
  for (const pal of palettes) {
    const p = PALETTES[pal];
    const cfg: FrameConfig = { w: gw, h: gh, bpc: p.bpc, tileCols: 4, tileRows: 3, ecc: 0 };
    let enc: FrameEncoder;
    try {
      enc = new FrameEncoder({ bytes, meta }, cfg, 1);
    } catch {
      continue;
    }
    for (const px of cellPx) {
      const fill = (px * (gw + 2 * QUIET)) / W;
      if (fill > 0.98) continue;
      for (const c of conditions) {
        let ok = 0;
        let tot = 0;
        let lock = 0;
        let ms = 0;
        let amb = 0;
        const N = quick ? 2 : 3;
        for (let i = 0; i < N; i++) {
          const img = render(enc.next(), cfg, p.colors, { width: W, height: H, corners: viewCorners(W, H, cfg, { fill, skew: 0.06, rotate: 3 }), seed: i + 7, ...c.cam });
          const r = decodeFrame(img);
          ok += r.blocksOk;
          tot += r.blocksOk + r.blocksBad || enc.layout.numBlocks;
          lock += r.found ? 1 : 0;
          ms += r.ms.total;
          amb += r.ambiguity ?? 1;
        }
        console.log(
          `${`${gw}x${gh}`.padEnd(9)} ${pal.padEnd(8)} ${String(px).padStart(3)}px  ${c.name.padEnd(9)} ${`${lock}/${N}`.padStart(4)}  ${((100 * ok) / tot).toFixed(0).padStart(7)}%  ${(amb / N).toFixed(2).padStart(9)}  ${(ms / N).toFixed(0).padStart(8)}  ${enc.layout.numBlocks * enc.layout.payloadBytes} B`,
        );
      }
    }
  }

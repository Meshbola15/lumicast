// Generates the app icons (PNG) with no dependencies. Run: node scripts/icons.ts
import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';

const PAL = [[0, 0, 0], [0, 230, 230], [235, 0, 200], [255, 214, 0]];

function crc32(b: Buffer): number {
  let c = ~0;
  for (const x of b) {
    c ^= x;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return ~c >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

function icon(size: number): Buffer {
  const N = 8; // 8x8 cells inside a margin
  const margin = Math.round(size * 0.16);
  const cell = (size - 2 * margin) / N;
  const raw = Buffer.alloc(size * (size * 3 + 1));
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const cells = Array.from({ length: N * N }, () => PAL[(rnd() * 4) | 0]);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 3 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      let c = [16, 15, 20];
      const gx = Math.floor((x - margin) / cell);
      const gy = Math.floor((y - margin) / cell);
      if (gx >= 0 && gy >= 0 && gx < N && gy < N) {
        // finder-like corner squares
        const corner = (gx < 3 || gx >= N - 3) && (gy < 3 || gy >= N - 3);
        if (corner) {
          const lx = gx < 3 ? gx : gx - (N - 3);
          const ly = gy < 3 ? gy : gy - (N - 3);
          c = lx === 1 && ly === 1 ? [0, 0, 0] : [255, 255, 255];
          if (lx !== 1 || ly !== 1) c = [245, 245, 245];
          if (lx === 1 && ly === 1) c = [16, 15, 20];
        } else c = cells[gy * N + gx];
      }
      const o = y * (size * 3 + 1) + 1 + x * 3;
      raw[o] = c[0];
      raw[o + 1] = c[1];
      raw[o + 2] = c[2];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

for (const s of [180, 192, 512]) writeFileSync(new URL(`../public/icon-${s}.png`, import.meta.url), icon(s));
console.log('icons written');

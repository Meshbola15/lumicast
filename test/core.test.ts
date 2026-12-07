import { describe, expect, it } from 'vitest';
import { crc32 } from '../src/core/util.ts';
import { buildLayout, decodeFormat, encodeFormat, type FrameConfig } from '../src/core/layout.ts';
import { LtDecoder, LtEncoder } from '../src/core/lt.ts';
import { decodeMeta, decodePacket, encodeMeta, encodePacket } from '../src/core/packet.ts';
import { mulberry32 } from '../src/core/util.ts';

const CFG: FrameConfig = { w: 96, h: 54, bpc: 2, tileCols: 4, tileRows: 3, ecc: 0 };

describe('primitives', () => {
  it('crc32 matches the standard check value', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });

  it('format bits round-trip and reject corruption', () => {
    const bits = encodeFormat(CFG);
    expect(decodeFormat(bits)).toEqual(CFG);
    for (let i = 0; i < 32; i++) {
      const b = bits.slice();
      b[i] ^= 1;
      expect(decodeFormat(b)).toBeNull();
    }
    expect(decodeFormat(new Uint8Array(32))).toBeNull();
  });

  it('layout has sane capacity', () => {
    const L = buildLayout(CFG);
    expect(L.numBlocks).toBe(12);
    expect(L.payloadBytes).toBeGreaterThan(60);
    expect(L.dataOrder.length).toBeGreaterThan(4000);
  });

  it('packets and metadata round-trip; CRC catches bit flips', () => {
    const payload = new Uint8Array(80).map((_, i) => i * 7);
    const bytes = encodePacket({ session: 0xbeef, k: 1234, esi: 99, payload }, 92, 80);
    const p = decodePacket(bytes, 80)!;
    expect(p.session).toBe(0xbeef);
    expect(p.k).toBe(1234);
    expect(p.esi).toBe(99);
    expect([...p.payload]).toEqual([...payload]);
    bytes[20] ^= 4;
    expect(decodePacket(bytes, 80)).toBeNull();
    const m = { size: 123456, sha256: new Uint8Array(32).fill(3), name: 'a very long file name that will not fit in the packet at all.png' };
    const back = decodeMeta(encodeMeta(m, 60));
    expect(back.size).toBe(123456);
    expect(back.name.endsWith('.png')).toBe(true);
  });
});

describe('LT fountain code', () => {
  for (const size of [1, 500, 20_000, 120_000]) {
    it(`recovers ${size} bytes with random loss and modest overhead`, () => {
      const rnd = mulberry32(size);
      const data = new Uint8Array(size).map(() => (rnd() * 256) | 0);
      const enc = new LtEncoder(data, 81);
      const dec = new LtDecoder(enc.k, 81);
      let sent = 0;
      for (let esi = 1000; !dec.done && sent < enc.k * 3 + 20; esi++) {
        if (rnd() < 0.3) continue; // dropped
        dec.add(esi, enc.symbol(esi));
        dec.maybeSolve();
        sent++;
      }
      expect(dec.done).toBe(true);
      expect([...dec.data.subarray(0, size)]).toEqual([...data]);
      const overhead = dec.received / enc.k;
      console.log(`K=${enc.k} received=${dec.received} overhead=${((overhead - 1) * 100).toFixed(1)}%`);
      expect(overhead).toBeLessThan(enc.k < 20 ? 3 : 1.25);
    });
  }
});

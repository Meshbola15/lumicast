import { describe, expect, it } from 'vitest';
import { rsDecode, rsEncode } from '../src/core/rs.ts';
import { mulberry32 } from '../src/core/util.ts';

describe('Reed–Solomon', () => {
  const rnd = mulberry32(42);
  const rb = () => (rnd() * 256) | 0;

  for (const [k, nsym] of [[10, 4], [80, 8], [180, 24], [223, 32]]) {
    it(`k=${k} nsym=${nsym}: corrects up to ${nsym / 2} errors, rejects or flags more`, () => {
      for (let trial = 0; trial < 60; trial++) {
        const msg = Uint8Array.from({ length: k }, rb);
        const cw = new Uint8Array(k + nsym);
        cw.set(msg);
        cw.set(rsEncode(msg, nsym), k);
        const nerr = trial % (nsym / 2 + 1);
        const bad = cw.slice();
        const pos = new Set<number>();
        while (pos.size < nerr) pos.add((rnd() * cw.length) | 0);
        for (const p of pos) bad[p] ^= 1 + ((rnd() * 255) | 0);
        expect(rsDecode(bad, nsym)).toBe(nerr);
        expect([...bad]).toEqual([...cw]);
      }
      // too many errors: must not silently claim success with wrong data
      let silentlyWrong = 0;
      for (let trial = 0; trial < 60; trial++) {
        const msg = Uint8Array.from({ length: k }, rb);
        const cw = new Uint8Array(k + nsym);
        cw.set(msg);
        cw.set(rsEncode(msg, nsym), k);
        const bad = cw.slice();
        for (let i = 0; i < nsym; i++) bad[(rnd() * cw.length) | 0] ^= 1 + ((rnd() * 255) | 0);
        const r = rsDecode(bad, nsym);
        if (r >= 0 && bad.some((v, i) => v !== cw[i])) silentlyWrong++;
      }
      // miscorrections are possible in principle; CRC32 catches them downstream
      expect(silentlyWrong).toBeLessThan(10);
    });
  }
});

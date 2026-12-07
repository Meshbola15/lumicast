// A block on screen = packet bytes protected by interleaved Reed–Solomon codewords.
// Codeword j holds the block bytes at positions j, j+m, j+2m, ... so a burst of
// bad cells is spread over all codewords.

import type { Layout } from './layout.ts';
import { rsDecode, rsEncode } from './rs.ts';

/** Packet message (header + payload + CRC) -> block bytes. */
export function encodeBlock(L: Layout, msg: Uint8Array): Uint8Array {
  const { m, len, nsym } = L.rs;
  if (!L.rs.parity) return msg;
  const out = new Uint8Array(L.blockBytes);
  let off = 0;
  for (let j = 0; j < m; j++) {
    const k = len[j] - nsym[j];
    const cw = new Uint8Array(len[j]);
    cw.set(msg.subarray(off, off + k));
    off += k;
    cw.set(rsEncode(cw.subarray(0, k), nsym[j]), k);
    for (let i = 0; i < len[j]; i++) out[j + i * m] = cw[i];
  }
  return out;
}

/** Block bytes -> packet message, correcting what RS can. `fixed` = bytes corrected. */
export function decodeBlock(L: Layout, bytes: Uint8Array): { msg: Uint8Array; fixed: number } | null {
  const { m, len, nsym } = L.rs;
  if (!L.rs.parity) return { msg: bytes, fixed: 0 };
  const msg = new Uint8Array(L.blockBytes - L.rs.parity);
  let off = 0;
  let fixed = 0;
  for (let j = 0; j < m; j++) {
    const cw = new Uint8Array(len[j]);
    for (let i = 0; i < len[j]; i++) cw[i] = bytes[j + i * m];
    const r = rsDecode(cw, nsym[j]);
    if (r < 0) return null;
    fixed += r;
    const k = len[j] - nsym[j];
    msg.set(cw.subarray(0, k), off);
    off += k;
  }
  return { msg, fixed };
}

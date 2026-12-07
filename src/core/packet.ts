// One block on screen = one packet:
//   [0..1]  session id   (u16, random per transfer)
//   [2..4]  K            (u24, number of source symbols)
//   [5..7]  ESI          (u24, encoding symbol id; META_ESI = metadata packet)
//   [8..]   payload      (payloadBytes)
//   [..+4]  CRC32 over everything before it

import { CRC_BYTES, HEADER_BYTES } from './layout.ts';
import { crc32 } from './util.ts';

export const META_ESI = 0xffffff;
export const ESI_MOD = 0xfffff0;

export interface Packet {
  session: number;
  k: number;
  esi: number;
  payload: Uint8Array;
}

export interface FileMeta {
  size: number;
  sha256: Uint8Array;
  name: string;
}

/** Header + payload + CRC32 (the RS layer, if any, is added by block.ts). */
export function encodePacket(p: Packet, payloadBytes: number): Uint8Array {
  const out = new Uint8Array(HEADER_BYTES + payloadBytes + CRC_BYTES);
  out[0] = (p.session >>> 8) & 255;
  out[1] = p.session & 255;
  out[2] = (p.k >>> 16) & 255;
  out[3] = (p.k >>> 8) & 255;
  out[4] = p.k & 255;
  out[5] = (p.esi >>> 16) & 255;
  out[6] = (p.esi >>> 8) & 255;
  out[7] = p.esi & 255;
  out.set(p.payload.subarray(0, payloadBytes), HEADER_BYTES);
  const end = HEADER_BYTES + payloadBytes;
  const crc = crc32(out, 0, end);
  out[end] = crc >>> 24;
  out[end + 1] = (crc >>> 16) & 255;
  out[end + 2] = (crc >>> 8) & 255;
  out[end + 3] = crc & 255;
  return out;
}

export function decodePacket(bytes: Uint8Array, payloadBytes: number): Packet | null {
  const end = HEADER_BYTES + payloadBytes;
  if (bytes.length < end + CRC_BYTES) return null;
  const crc = ((bytes[end] << 24) | (bytes[end + 1] << 16) | (bytes[end + 2] << 8) | bytes[end + 3]) >>> 0;
  if (crc32(bytes, 0, end) !== crc) return null;
  const k = (bytes[2] << 16) | (bytes[3] << 8) | bytes[4];
  if (k === 0) return null;
  return {
    session: (bytes[0] << 8) | bytes[1],
    k,
    esi: (bytes[5] << 16) | (bytes[6] << 8) | bytes[7],
    payload: bytes.slice(HEADER_BYTES, end),
  };
}

export function encodeMeta(m: FileMeta, payloadBytes: number): Uint8Array {
  const out = new Uint8Array(payloadBytes);
  new DataView(out.buffer).setUint32(0, m.size);
  out.set(m.sha256, 4);
  const room = Math.min(255, payloadBytes - 37);
  const enc = new TextEncoder();
  let name = m.name;
  let nb = enc.encode(name);
  while (nb.length > room) {
    // keep the extension when truncating
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && name.length - dot <= 8 ? name.slice(dot) : '';
    const stem = name.slice(0, name.length - ext.length);
    name = stem.slice(0, Math.max(1, stem.length - 1)) + ext;
    if (stem.length <= 1) name = name.slice(0, -1);
    nb = enc.encode(name);
  }
  out[36] = nb.length;
  out.set(nb, 37);
  return out;
}

export function decodeMeta(payload: Uint8Array): FileMeta {
  const size = new DataView(payload.buffer, payload.byteOffset).getUint32(0);
  const sha256 = payload.slice(4, 36);
  const len = Math.min(payload[36], payload.length - 37);
  const name = new TextDecoder().decode(payload.subarray(37, 37 + len)) || 'lumicast.bin';
  return { size, sha256, name };
}

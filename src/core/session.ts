// Receiver-side transfer state: packets in, verified file out.

import { LtDecoder } from './lt.ts';
import { META_ESI, decodeMeta, type FileMeta, type Packet } from './packet.ts';
import { bytesEqual, sha256 } from './util.ts';

export interface ReceivedFile {
  meta: FileMeta;
  bytes: Uint8Array;
  sha256: Uint8Array;
  verified: boolean;
}

export type AddResult = 'new' | 'dup' | 'meta' | 'ignored';

export class TransferReceiver {
  session = -1;
  k = 0;
  symbolSize = 0;
  decoder: LtDecoder | null = null;
  meta: FileMeta | null = null;
  /** Number of times a new sender session replaced the current one. */
  resets = 0;
  startedAt = 0;

  add(p: Packet, nowMs = 0): AddResult {
    if (p.session !== this.session || p.k !== this.k || p.payload.length !== this.symbolSize) {
      if (this.decoder?.done && p.session === this.session) return 'ignored';
      if (this.session !== -1) this.resets++;
      this.session = p.session;
      this.k = p.k;
      this.symbolSize = p.payload.length;
      this.decoder = new LtDecoder(p.k, p.payload.length);
      this.meta = null;
      this.startedAt = nowMs;
    }
    if (p.esi === META_ESI) {
      if (!this.meta) {
        this.meta = decodeMeta(p.payload);
        return 'meta';
      }
      return 'dup';
    }
    return this.decoder!.add(p.esi, p.payload) ? 'new' : 'dup';
  }

  /** Call after a batch of packets. */
  solve(): void {
    this.decoder?.maybeSolve();
  }

  get received(): number {
    return this.decoder?.received ?? 0;
  }

  get decodedSymbols(): number {
    return this.decoder?.knownCount ?? 0;
  }

  get complete(): boolean {
    return !!(this.decoder?.done && this.meta);
  }

  async finish(): Promise<ReceivedFile> {
    if (!this.decoder || !this.meta) throw new Error('not complete');
    const bytes = this.decoder.data.slice(0, this.meta.size);
    const h = await sha256(bytes);
    return { meta: this.meta, bytes, sha256: h, verified: bytesEqual(h, this.meta.sha256) };
  }
}

// LT fountain code with a robust soliton degree distribution.
// The decoder peels, and falls back to Gaussian elimination over GF(2) when
// peeling stalls, which keeps the reception overhead low for small K.

import { hash32, mulberry32 } from './util.ts';

export const LT_C = 0.05;
export const LT_DELTA = 0.5;

const cdfCache = new Map<number, Float64Array>();

export function robustSolitonCdf(k: number, c = LT_C, delta = LT_DELTA): Float64Array {
  const cached = cdfCache.get(k);
  if (cached) return cached;
  const p = new Float64Array(k + 1);
  if (k === 1) {
    p[1] = 1;
  } else {
    const R = c * Math.log(k / delta) * Math.sqrt(k);
    const spike = Math.max(1, Math.min(k, Math.floor(k / R)));
    p[1] = 1 / k;
    for (let d = 2; d <= k; d++) p[d] = 1 / (d * (d - 1));
    for (let d = 1; d < spike; d++) p[d] += R / (d * k);
    p[spike] += (R * Math.log(R / delta)) / k;
  }
  let sum = 0;
  for (let d = 1; d <= k; d++) sum += Math.max(0, p[d]);
  const cdf = new Float64Array(k + 1);
  let acc = 0;
  for (let d = 1; d <= k; d++) {
    acc += Math.max(0, p[d]) / sum;
    cdf[d] = acc;
  }
  cdf[k] = 1;
  cdfCache.set(k, cdf);
  return cdf;
}

/** Source symbol indices XORed into encoding symbol `esi`. */
export function ltIndices(k: number, esi: number): number[] {
  const cdf = robustSolitonCdf(k);
  const rnd = mulberry32(hash32(esi ^ 0x5bd1e995) ^ k);
  const u = rnd();
  let lo = 1;
  let hi = k;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cdf[mid] >= u) hi = mid;
    else lo = mid + 1;
  }
  const d = lo;
  if (d === k) return Array.from({ length: k }, (_, i) => i);
  const set = new Set<number>();
  while (set.size < d) set.add(Math.floor(rnd() * k));
  return [...set];
}

export class LtEncoder {
  readonly k: number;
  readonly symbolSize: number;
  private readonly src: Uint8Array;

  constructor(data: Uint8Array, symbolSize: number) {
    this.symbolSize = symbolSize;
    this.k = Math.max(1, Math.ceil(data.length / symbolSize));
    this.src = new Uint8Array(this.k * symbolSize);
    this.src.set(data);
  }

  symbol(esi: number): Uint8Array {
    const S = this.symbolSize;
    const out = new Uint8Array(S);
    for (const i of ltIndices(this.k, esi)) {
      const off = i * S;
      for (let j = 0; j < S; j++) out[j] ^= this.src[off + j];
    }
    return out;
  }
}

interface Equation {
  idx: number[];
  data: Uint8Array;
  alive: boolean;
}

export class LtDecoder {
  readonly k: number;
  readonly symbolSize: number;
  readonly data: Uint8Array;
  readonly known: Uint8Array;
  knownCount = 0;
  /** Packets accepted (distinct ESIs). */
  received = 0;
  private eqs: Equation[] = [];
  private watchers: number[][];
  private seen = new Set<number>();
  private lastGaussianAt = 0;
  maxGaussian = 1500;

  constructor(k: number, symbolSize: number) {
    this.k = k;
    this.symbolSize = symbolSize;
    this.data = new Uint8Array(k * symbolSize);
    this.known = new Uint8Array(k);
    this.watchers = Array.from({ length: k }, () => []);
  }

  get done(): boolean {
    return this.knownCount === this.k;
  }

  /** Returns false if this ESI was already seen. */
  add(esi: number, payload: Uint8Array): boolean {
    if (this.done) return false;
    if (this.seen.has(esi)) return false;
    this.seen.add(esi);
    this.received++;
    const S = this.symbolSize;
    const data = payload.slice(0, S);
    const idx: number[] = [];
    for (const i of ltIndices(this.k, esi)) {
      if (this.known[i]) {
        const off = i * S;
        for (let j = 0; j < S; j++) data[j] ^= this.data[off + j];
      } else idx.push(i);
    }
    if (idx.length === 0) return true;
    if (idx.length === 1) {
      this.resolve(idx[0], data);
      return true;
    }
    const id = this.eqs.length;
    this.eqs.push({ idx, data, alive: true });
    for (const i of idx) this.watchers[i].push(id);
    return true;
  }

  /** Try GF(2) elimination if peeling has stalled. Cheap to call often. */
  maybeSolve(): void {
    if (this.done) return;
    if (this.received < this.k) return;
    // rate-limit: only retry after a few more packets arrived
    if (this.received - this.lastGaussianAt < Math.max(2, Math.ceil(this.k * 0.01))) return;
    this.lastGaussianAt = this.received;
    this.gaussian();
  }

  private resolve(i: number, d: Uint8Array): void {
    const S = this.symbolSize;
    const queue: number[] = [];
    const set = (s: number, src: Uint8Array) => {
      if (this.known[s]) return;
      this.known[s] = 1;
      this.knownCount++;
      this.data.set(src.subarray(0, S), s * S);
      queue.push(s);
    };
    set(i, d);
    while (queue.length) {
      const s = queue.pop()!;
      const off = s * S;
      for (const id of this.watchers[s]) {
        const eq = this.eqs[id];
        if (!eq.alive) continue;
        const pos = eq.idx.indexOf(s);
        if (pos < 0) continue;
        for (let j = 0; j < S; j++) eq.data[j] ^= this.data[off + j];
        eq.idx.splice(pos, 1);
        if (eq.idx.length <= 1) {
          eq.alive = false;
          if (eq.idx.length === 1) set(eq.idx[0], eq.data);
        }
      }
      this.watchers[s] = [];
    }
  }

  private gaussian(): void {
    const S = this.symbolSize;
    const unknown: number[] = [];
    const col = new Int32Array(this.k).fill(-1);
    for (let i = 0; i < this.k; i++) if (!this.known[i]) {
      col[i] = unknown.length;
      unknown.push(i);
    }
    const n = unknown.length;
    if (n === 0 || n > this.maxGaussian) return;
    const live = this.eqs.filter((e) => e.alive);
    if (live.length < n) return;
    const words = (n + 31) >>> 5;
    const E = live.length;
    const rows = new Uint32Array(E * words);
    const data = new Uint8Array(E * S);
    live.forEach((e, r) => {
      for (const i of e.idx) {
        const c = col[i];
        rows[r * words + (c >>> 5)] ^= 1 << (c & 31);
      }
      data.set(e.data, r * S);
    });
    const tmpW = new Uint32Array(words);
    const tmpD = new Uint8Array(S);
    let rank = 0;
    for (let c = 0; c < n; c++) {
      const w = c >>> 5;
      const bit = 1 << (c & 31);
      let piv = -1;
      for (let r = rank; r < E; r++) if (rows[r * words + w] & bit) {
        piv = r;
        break;
      }
      if (piv < 0) return; // rank deficient: wait for more packets
      if (piv !== rank) {
        tmpW.set(rows.subarray(piv * words, piv * words + words));
        rows.copyWithin(piv * words, rank * words, rank * words + words);
        rows.set(tmpW, rank * words);
        tmpD.set(data.subarray(piv * S, piv * S + S));
        data.copyWithin(piv * S, rank * S, rank * S + S);
        data.set(tmpD, rank * S);
      }
      const pr = rank * words;
      const pd = rank * S;
      for (let r = 0; r < E; r++) {
        if (r === rank || !(rows[r * words + w] & bit)) continue;
        const rr = r * words;
        for (let j = w; j < words; j++) rows[rr + j] ^= rows[pr + j];
        const rd = r * S;
        for (let j = 0; j < S; j++) data[rd + j] ^= data[pd + j];
      }
      rank++;
    }
    for (const e of live) e.alive = false;
    for (let c = 0; c < n; c++) {
      const s = unknown[c];
      this.known[s] = 1;
      this.knownCount++;
      this.data.set(data.subarray(c * S, c * S + S), s * S);
      this.watchers[s] = [];
    }
  }
}

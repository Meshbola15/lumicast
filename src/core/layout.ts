// Frame geometry. All coordinates are in grid cells; x right, y down.
//
//  ┌──────────┬───────── calibration (2 rows) ─────────┬──────────┐
//  │ finder   │                                         │  finder  │
//  │ + format │               data cells                │ + format │
//  ├──────────┘                                         └──────────┤
//  │                         data cells                            │
//  ├──────────┐                                         ┌──────────┤
//  │ finder   │               data cells                │  finder  │
//  │ + format │                                         │ + format │
//  └──────────┴───────── calibration (2 rows) ─────────┴──────────┘
//
// Each 10x10 corner region holds a 7x7 finder (1:1:3:1:1 rings), a 1-cell white
// separator, 8 format bits drawn as 2x2 black/white blocks, and a 2x2 orientation
// block that is black only in the top-left corner.

import { hash32 } from './util.ts';

export const FINDER = 7;
export const CORNER = 10;
/** Minimum white margin (in cells) the sender draws around the grid. */
export const QUIET = 2;
export const HEADER_BYTES = 8;
export const CRC_BYTES = 4;
export const MIN_PAYLOAD = 40;

/** Special cell values (palette indices are 0..n-1). */
export const BLACK = 254;
export const WHITE = 255;

export const KIND_DATA = 0;
export const KIND_BLACK = 1;
export const KIND_WHITE = 2;
export const KIND_FORMAT = 3;
export const KIND_ORIENT = 4;
export const KIND_CAL = 5;

export interface FrameConfig {
  /** Grid width in cells (even, 32..254). */
  w: number;
  /** Grid height in cells (even, 24..254). */
  h: number;
  /** Bits per cell: 1, 2 or 3 (2, 4 or 8 colours). */
  bpc: number;
  /** Blocks are laid out as tileCols x tileRows tiles (1..8 each). */
  tileCols: number;
  tileRows: number;
  /** Reserved for in-block error correction (0 = none). */
  ecc: number;
}

export interface Layout {
  cfg: FrameConfig;
  /** Number of colours, 2^bpc. */
  n: number;
  kind: Uint8Array;
  /** Fixed cell values (BLACK/WHITE/palette index) for non-data cells. */
  fixed: Uint8Array;
  /** Data cell indices in stream order (tile-major). */
  dataOrder: Uint32Array;
  numBlocks: number;
  cellsPerBlock: number;
  blockBytes: number;
  payloadBytes: number;
  /** Whitening value per stream position (XORed into each cell value). */
  whiten: Uint8Array;
  /** Reed–Solomon layout inside each block. */
  rs: RsPlan;
  /** Centres of the 32 format bits, grid coords. */
  formatCenters: [number, number][];
  /** Centres of the 4 orientation blocks, TL TR BR BL. */
  orientCenters: [number, number][];
  /** Finder centres, TL TR BR BL. */
  finderCenters: [number, number][];
  /** Number of full palette cycles in each calibration row. */
  calSegments: number;
  /** Grid row (centre y) sampled for top / bottom calibration. */
  calTopY: number;
  calBottomY: number;
}

// Corner order everywhere: TL, TR, BR, BL (clockwise, y down).
export function cornerMap(c: number, w: number, h: number, x: number, y: number, size: number): [number, number] {
  const right = c === 1 || c === 2;
  const bottom = c === 2 || c === 3;
  return [right ? w - x - size : x, bottom ? h - y - size : y];
}

const FORMAT_LOCAL: [number, number][] = [
  [0, 8], [2, 8], [4, 8], [6, 8],
  [8, 0], [8, 2], [8, 4], [8, 6],
];

export function finderCenters(w: number, h: number): [number, number][] {
  const a = FINDER / 2;
  return [[a, a], [w - a, a], [w - a, h - a], [a, h - a]];
}

export function formatCenters(w: number, h: number): [number, number][] {
  const out: [number, number][] = [];
  for (let c = 0; c < 4; c++) {
    for (const [lx, ly] of FORMAT_LOCAL) {
      const [x, y] = cornerMap(c, w, h, lx, ly, 2);
      out.push([x + 1, y + 1]);
    }
  }
  return out;
}

export function orientCenters(w: number, h: number): [number, number][] {
  const out: [number, number][] = [];
  for (let c = 0; c < 4; c++) {
    const [x, y] = cornerMap(c, w, h, 8, 8, 2);
    out.push([x + 1, y + 1]);
  }
  return out;
}

/** Fraction of each block spent on Reed–Solomon parity, per ecc level. */
export const ECC_FRACTION = [0, 0.06, 0.12, 0.2];

export interface RsPlan {
  /** Number of interleaved RS codewords per block (blocks over 255 bytes need several). */
  m: number;
  /** Length and parity count of each codeword. */
  len: number[];
  nsym: number[];
  parity: number;
}

export function rsPlan(blockBytes: number, ecc: number): RsPlan {
  const m = Math.max(1, Math.ceil(blockBytes / 255));
  const len: number[] = [];
  const nsym: number[] = [];
  for (let j = 0; j < m; j++) {
    const l = Math.floor((blockBytes - j - 1) / m) + 1;
    len.push(l);
    nsym.push(ecc ? Math.max(2, 2 * Math.round((l * ECC_FRACTION[ecc]) / 2)) : 0);
  }
  return { m, len, nsym, parity: nsym.reduce((a, b) => a + b, 0) };
}

export function configError(cfg: FrameConfig): string | null {
  const { w, h, bpc, tileCols, tileRows, ecc } = cfg;
  if (!Number.isInteger(w) || w % 2 || w < 32 || w > 254) return 'width must be even, 32..254';
  if (!Number.isInteger(h) || h % 2 || h < 24 || h > 254) return 'height must be even, 24..254';
  if (bpc < 1 || bpc > 3) return 'bits per cell must be 1..3';
  if (tileCols < 1 || tileCols > 8 || tileRows < 1 || tileRows > 8) return 'tiles must be 1..8';
  if (ecc < 0 || ecc > 3) return 'ecc level must be 0..3';
  return null;
}

const layoutCache = new Map<string, Layout>();

export function configKey(c: FrameConfig): string {
  return `${c.w}x${c.h}b${c.bpc}t${c.tileCols}x${c.tileRows}e${c.ecc}`;
}

export function getLayout(cfg: FrameConfig): Layout {
  const key = configKey(cfg);
  let l = layoutCache.get(key);
  if (!l) {
    l = buildLayout(cfg);
    layoutCache.set(key, l);
  }
  return l;
}

export function buildLayout(cfg: FrameConfig): Layout {
  const err = configError(cfg);
  if (err) throw new Error(`invalid frame config: ${err}`);
  const { w, h, bpc } = cfg;
  const n = 1 << bpc;
  const kind = new Uint8Array(w * h);
  const fixed = new Uint8Array(w * h);
  const set = (x: number, y: number, k: number, v: number) => {
    kind[y * w + x] = k;
    fixed[y * w + x] = v;
  };

  for (let c = 0; c < 4; c++) {
    // whole corner region white first
    for (let y = 0; y < CORNER; y++)
      for (let x = 0; x < CORNER; x++) {
        const [mx, my] = cornerMap(c, w, h, x, y, 1);
        set(mx, my, KIND_WHITE, WHITE);
      }
    // finder rings
    for (let y = 0; y < FINDER; y++)
      for (let x = 0; x < FINDER; x++) {
        const d = Math.max(Math.abs(x - 3), Math.abs(y - 3));
        const black = d !== 2;
        const [mx, my] = cornerMap(c, w, h, x, y, 1);
        set(mx, my, black ? KIND_BLACK : KIND_WHITE, black ? BLACK : WHITE);
      }
    for (const [lx, ly] of FORMAT_LOCAL) {
      const [bx, by] = cornerMap(c, w, h, lx, ly, 2);
      for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) set(bx + dx, by + dy, KIND_FORMAT, WHITE);
    }
    const [ox, oy] = cornerMap(c, w, h, 8, 8, 2);
    for (let dy = 0; dy < 2; dy++)
      for (let dx = 0; dx < 2; dx++) set(ox + dx, oy + dy, KIND_ORIENT, c === 0 ? BLACK : WHITE);
  }

  // calibration rows
  for (const y of [0, 1, h - 2, h - 1])
    for (let x = CORNER; x < w - CORNER; x++) set(x, y, KIND_CAL, (x - CORNER) % n);
  const calSegments = Math.floor((w - 2 * CORNER) / n);

  // data cells, tile-major order
  const tiles: number[][] = [];
  for (let t = 0; t < cfg.tileCols * cfg.tileRows; t++) tiles.push([]);
  for (let y = 0; y < h; y++) {
    const ty = Math.floor((y * cfg.tileRows) / h);
    for (let x = 0; x < w; x++) {
      if (kind[y * w + x] !== KIND_DATA) continue;
      const tx = Math.floor((x * cfg.tileCols) / w);
      tiles[ty * cfg.tileCols + tx].push(y * w + x);
    }
  }
  const dataOrder = Uint32Array.from(tiles.flat());
  const numBlocks = cfg.tileCols * cfg.tileRows;
  const cellsPerBlock = Math.floor(dataOrder.length / numBlocks);
  const blockBytes = Math.floor((cellsPerBlock * bpc) / 8);
  const rs = rsPlan(blockBytes, cfg.ecc);
  const payloadBytes = blockBytes - HEADER_BYTES - CRC_BYTES - rs.parity;
  if (payloadBytes < MIN_PAYLOAD)
    throw new Error(`invalid frame config: blocks too small (${payloadBytes} B payload, need ${MIN_PAYLOAD})`);

  const whiten = new Uint8Array(dataOrder.length);
  for (let s = 0; s < whiten.length; s++) whiten[s] = hash32(s * 0x9e3779b1 + 0x1234567) & (n - 1);

  return {
    cfg,
    n,
    kind,
    fixed,
    dataOrder,
    numBlocks,
    cellsPerBlock,
    blockBytes,
    payloadBytes,
    whiten,
    rs,
    formatCenters: formatCenters(w, h),
    orientCenters: orientCenters(w, h),
    finderCenters: finderCenters(w, h),
    calSegments,
    calTopY: 1.5,
    calBottomY: h - 1.5,
  };
}

// ---------- format bits ----------

export function encodeFormat(cfg: FrameConfig): Uint8Array {
  const v =
    (((cfg.w / 2) & 127) << 17) |
    (((cfg.h / 2) & 127) << 10) |
    ((cfg.bpc - 1) << 8) |
    ((cfg.tileCols - 1) << 5) |
    ((cfg.tileRows - 1) << 2) |
    cfg.ecc;
  const bytes = new Uint8Array([(v >>> 16) & 255, (v >>> 8) & 255, v & 255]);
  const crc = formatCrc(bytes);
  const bits = new Uint8Array(32);
  const all = [...bytes, crc];
  for (let i = 0; i < 32; i++) bits[i] = (all[i >> 3] >> (7 - (i & 7))) & 1;
  return bits;
}

function formatCrc(bytes: Uint8Array): number {
  // simple CRC-8 (poly 0x07) with a non-zero xor-out so an all-white frame never parses
  let c = 0;
  for (const b of bytes) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 0x80 ? ((c << 1) ^ 0x07) & 0xff : (c << 1) & 0xff;
  }
  return c ^ 0x5a;
}

export function decodeFormat(bits: ArrayLike<number>): FrameConfig | null {
  const all = new Uint8Array(4);
  for (let i = 0; i < 32; i++) if (bits[i]) all[i >> 3] |= 1 << (7 - (i & 7));
  if (formatCrc(all.subarray(0, 3)) !== all[3]) return null;
  const v = (all[0] << 16) | (all[1] << 8) | all[2];
  const cfg: FrameConfig = {
    w: ((v >>> 17) & 127) * 2,
    h: ((v >>> 10) & 127) * 2,
    bpc: ((v >>> 8) & 3) + 1,
    tileCols: ((v >>> 5) & 7) + 1,
    tileRows: ((v >>> 2) & 7) + 1,
    ecc: v & 3,
  };
  if (configError(cfg)) return null;
  try {
    getLayout(cfg);
  } catch {
    return null;
  }
  return cfg;
}

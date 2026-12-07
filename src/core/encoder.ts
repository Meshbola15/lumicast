// Turns a file into an endless stream of frames (arrays of cell values).

import {
  BLACK,
  KIND_FORMAT,
  WHITE,
  encodeFormat,
  getLayout,
  type FrameConfig,
  type Layout,
} from './layout.ts';
import { LtEncoder } from './lt.ts';
import { ESI_MOD, META_ESI, encodeMeta, encodePacket, type FileMeta } from './packet.ts';

export interface EncoderOptions {
  /** A metadata packet is sent in block 0 of every `metaEvery`-th frame. */
  metaEvery?: number;
}

export function fixedTemplate(layout: Layout): Uint8Array {
  const { w, h } = layout.cfg;
  const cells = layout.fixed.slice();
  const bits = encodeFormat(layout.cfg);
  layout.formatCenters.forEach(([cx, cy], i) => {
    const v = bits[i] ? BLACK : WHITE;
    for (let dy = -1; dy < 1; dy++)
      for (let dx = -1; dx < 1; dx++) {
        const idx = (cy + dy) * w + (cx + dx);
        if (layout.kind[idx] === KIND_FORMAT) cells[idx] = v;
      }
  });
  void h;
  return cells;
}

/** Write bytes into the cells of block `b` (MSB first, whitened). */
export function writeBlock(cells: Uint8Array, layout: Layout, b: number, bytes: Uint8Array): void {
  const { bpc } = layout.cfg;
  const base = b * layout.cellsPerBlock;
  const nbits = bytes.length * 8;
  let bit = 0;
  for (let j = 0; j < layout.cellsPerBlock; j++) {
    let v = 0;
    for (let t = 0; t < bpc; t++, bit++) {
      const x = bit < nbits ? (bytes[bit >> 3] >> (7 - (bit & 7))) & 1 : 0;
      v = (v << 1) | x;
    }
    const s = base + j;
    cells[layout.dataOrder[s]] = v ^ layout.whiten[s];
  }
}

export class FrameEncoder {
  readonly layout: Layout;
  readonly session: number;
  readonly lt: LtEncoder;
  readonly meta: FileMeta;
  frameNo = 0;
  esi = 0;
  private readonly template: Uint8Array;
  private readonly metaBlock: Uint8Array;
  private readonly metaEvery: number;

  constructor(file: { bytes: Uint8Array; meta: FileMeta }, cfg: FrameConfig, session: number, opts: EncoderOptions = {}) {
    this.layout = getLayout(cfg);
    this.session = session & 0xffff;
    this.meta = file.meta;
    this.metaEvery = opts.metaEvery ?? 4;
    this.lt = new LtEncoder(file.bytes, this.layout.payloadBytes);
    if (this.lt.k >= META_ESI) throw new Error('file too large');
    this.template = fixedTemplate(this.layout);
    // leftover data cells (beyond the last block) carry whitening noise only
    const used = this.layout.numBlocks * this.layout.cellsPerBlock;
    for (let s = used; s < this.layout.dataOrder.length; s++) this.template[this.layout.dataOrder[s]] = this.layout.whiten[s];
    const { blockBytes, payloadBytes } = this.layout;
    this.metaBlock = encodePacket(
      { session: this.session, k: this.lt.k, esi: META_ESI, payload: encodeMeta(file.meta, payloadBytes) },
      blockBytes,
      payloadBytes,
    );
  }

  get k(): number {
    return this.lt.k;
  }

  /** Produce the next frame: one value per cell (palette index, BLACK or WHITE). */
  next(): Uint8Array {
    const L = this.layout;
    const cells = this.template.slice();
    for (let b = 0; b < L.numBlocks; b++) {
      let bytes: Uint8Array;
      if (b === 0 && this.frameNo % this.metaEvery === 0) bytes = this.metaBlock;
      else {
        const esi = this.esi;
        this.esi = (this.esi + 1) % ESI_MOD;
        bytes = encodePacket(
          { session: this.session, k: this.lt.k, esi, payload: this.lt.symbol(esi) },
          L.blockBytes,
          L.payloadBytes,
        );
      }
      writeBlock(cells, L, b, bytes);
    }
    this.frameNo++;
    return cells;
  }
}

// ---------- palettes ----------

export type RGB = [number, number, number];

export const PALETTES: Record<string, { bpc: number; colors: RGB[]; label: string }> = {
  cmyk: { bpc: 2, label: '4 · black/cyan/magenta/yellow', colors: [[0, 0, 0], [0, 255, 255], [255, 0, 255], [255, 255, 0]] },
  rgbw: { bpc: 2, label: '4 · white/red/green/blue', colors: [[255, 255, 255], [255, 0, 0], [0, 255, 0], [0, 0, 255]] },
  cube: {
    bpc: 3,
    label: '8 · RGB cube corners',
    colors: [[0, 0, 0], [255, 0, 0], [0, 255, 0], [0, 0, 255], [0, 255, 255], [255, 0, 255], [255, 255, 0], [255, 255, 255]],
  },
  bw: { bpc: 1, label: '2 · black/white', colors: [[0, 0, 0], [255, 255, 255]] },
};

/** RGBA pixels for a frame at one pixel per cell. */
export function cellsToRGBA(cells: Uint8Array, palette: RGB[], out?: Uint8ClampedArray): Uint8ClampedArray {
  const px = out ?? new Uint8ClampedArray(cells.length * 4);
  for (let i = 0; i < cells.length; i++) {
    const v = cells[i];
    const o = i * 4;
    if (v === BLACK) {
      px[o] = px[o + 1] = px[o + 2] = 0;
    } else if (v === WHITE) {
      px[o] = px[o + 1] = px[o + 2] = 255;
    } else {
      const c = palette[v];
      px[o] = c[0];
      px[o + 1] = c[1];
      px[o + 2] = c[2];
    }
    px[o + 3] = 255;
  }
  return px;
}

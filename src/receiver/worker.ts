/// <reference lib="webworker" />
import { decodeFrame, type DecoderState } from '../core/decoder.ts';
import { rgbaSource, yuvSource, type ImageLike, type PixelSource } from '../core/pixels.ts';
import { getLayout } from '../core/layout.ts';
import { TransferReceiver } from '../core/session.ts';
import { toHex } from '../core/util.ts';
import type { Stats, WorkerIn, WorkerOut } from './protocol.ts';

declare const self: DedicatedWorkerGlobalScope;

let state: DecoderState = {};
let rx = new TransferReceiver();
let canvas: OffscreenCanvas | null = null;
let ctx: OffscreenCanvasRenderingContext2D | null = null;
let finished = false;

interface Rec {
  t: number;
  found: boolean;
  ok: number;
  bad: number;
  fresh: number;
  fixed: number;
  fixedBytes: number;
  ms: number;
}
let recs: Rec[] = [];
const totals = { frames: 0, found: 0, ok: 0, bad: 0, startT: 0, firstPacketT: 0 };

function post(m: WorkerOut, transfer: Transferable[] = []) {
  self.postMessage(m, transfer);
}

function reset() {
  state = {};
  rx = new TransferReceiver();
  finished = false;
  recs = [];
  Object.assign(totals, { frames: 0, found: 0, ok: 0, bad: 0, startT: 0, firstPacketT: 0 });
}

let vfBuf = new Uint8Array(0);
let sourceLabel = '';

/** Raw camera planes from a WebCodecs VideoFrame: no RGBA conversion needed. */
async function fromVideoFrame(f: VideoFrame): Promise<PixelSource | null> {
  try {
    const fmt = f.format;
    const rect = f.visibleRect;
    if (!fmt || !rect) return null;
    const size = f.allocationSize();
    if (vfBuf.length < size) vfBuf = new Uint8Array(size);
    const layout = await f.copyTo(vfBuf);
    const w = rect.width;
    const h = rect.height;
    sourceLabel = `VideoFrame ${fmt}`;
    switch (fmt) {
      case 'I420':
      case 'I420A':
        return yuvSource({ width: w, height: h, y: vfBuf, yOffset: layout[0].offset, yStride: layout[0].stride, u: vfBuf, uOffset: layout[1].offset, v: vfBuf, vOffset: layout[2].offset, uvStride: layout[1].stride, step: 1 });
      case 'NV12':
        return yuvSource({ width: w, height: h, y: vfBuf, yOffset: layout[0].offset, yStride: layout[0].stride, u: vfBuf, uOffset: layout[1].offset, v: vfBuf, vOffset: layout[1].offset + 1, uvStride: layout[1].stride, step: 2 });
      case 'RGBA':
      case 'RGBX':
      case 'BGRA':
      case 'BGRX':
        return rgbaSource({ data: vfBuf.subarray(layout[0].offset), width: w, height: h }, { stride: layout[0].stride, bgr: fmt.startsWith('B') });
      default:
        return null;
    }
  } finally {
    f.close();
  }
}

async function getSource(m: Extract<WorkerIn, { type: 'frame' }>): Promise<PixelSource | ImageLike | null> {
  if (m.videoFrame) {
    const fmt = m.videoFrame.format;
    const src = await fromVideoFrame(m.videoFrame).catch(() => null);
    if (!src) post({ type: 'need-fallback', reason: `VideoFrame format ${fmt ?? 'unknown'} unsupported` });
    return src;
  }
  if (m.bitmap) {
    sourceLabel = 'ImageBitmap → canvas';
    const { width, height } = m.bitmap;
    if (!canvas || canvas.width !== width || canvas.height !== height) {
      canvas = new OffscreenCanvas(width, height);
      ctx = canvas.getContext('2d', { willReadFrequently: true });
    }
    if (!ctx) {
      post({ type: 'need-imagedata' });
      m.bitmap.close();
      return null;
    }
    ctx.drawImage(m.bitmap, 0, 0);
    m.bitmap.close();
    return ctx.getImageData(0, 0, width, height);
  }
  if (m.buffer) {
    sourceLabel = 'canvas getImageData (main thread)';
    return { data: new Uint8ClampedArray(m.buffer), width: m.width!, height: m.height! };
  }
  return null;
}

self.onmessage = async (e: MessageEvent<WorkerIn>) => {
  const m = e.data;
  if (m.type === 'reset') {
    reset();
    post({ type: 'idle' });
    return;
  }
  if (m.type !== 'frame') return;
  const t = performance.now();
  if (!totals.startT) totals.startT = t;
  const img = await getSource(m);
  const tCopy = performance.now();
  if (!img) {
    post({ type: 'idle' });
    return;
  }
  const r = decodeFrame(img, state);
  let fresh = 0;
  if (!finished) {
    for (const p of r.packets) {
      const res = rx.add(p, t);
      if (res === 'new') fresh++;
    }
    if (r.packets.length && !totals.firstPacketT) totals.firstPacketT = t;
    rx.solve();
  }
  totals.frames++;
  if (r.found) totals.found++;
  totals.ok += r.blocksOk;
  totals.bad += r.blocksBad;
  const tEnd = performance.now();
  recs.push({ t: tEnd, found: r.found, ok: r.blocksOk, bad: r.blocksBad, fresh, fixed: r.blocksFixed, fixedBytes: r.bytesFixed, ms: tEnd - t });
  while (recs.length && recs[0].t < tEnd - 2000) recs.shift();

  const span = Math.max(0.25, (tEnd - recs[0].t) / 1000 + (recs.length > 1 ? (tEnd - recs[0].t) / 1000 / (recs.length - 1) : 0.05));
  const sum = (f: (x: Rec) => number) => recs.reduce((a, x) => a + f(x), 0);
  const symbolSize = rx.symbolSize;
  const k = rx.k;
  const received = rx.received;
  const needed = Math.ceil(k * 1.03) + 1;
  const freshPerSec = sum((x) => x.fresh) / span;
  const L = r.cfg ? getLayout(r.cfg) : null;
  const elapsed = totals.firstPacketT ? (tEnd - totals.firstPacketT) / 1000 : 0;

  const stats: Stats = {
    found: r.found,
    reason: r.reason ?? '',
    candidates: r.candidates,
    quad: r.quad,
    imgW: img.width,
    imgH: img.height,
    cfg: r.cfg,
    blockBytes: L?.blockBytes,
    payloadBytes: L?.payloadBytes,
    module: r.module,
    palette: r.palette,
    ambiguity: r.ambiguity,
    ms: { ...r.ms, worker: tEnd - t, copy: tCopy - t },
    source: sourceLabel,
    blocksFixedPerSec: sum((x) => x.fixed) / span,
    bytesFixedPerSec: sum((x) => x.fixedBytes) / span,
    decodeFps: recs.length / span,
    foundRate: sum((x) => (x.found ? 1 : 0)) / recs.length,
    okPerSec: sum((x) => x.ok) / span,
    badPerSec: sum((x) => x.bad) / span,
    frameOk: r.blocksOk,
    frameBad: r.blocksBad,
    kbps: (freshPerSec * symbolSize) / 1024,
    avgKbps: elapsed > 0 ? (received * symbolSize) / 1024 / elapsed : 0,
    session: rx.session >= 0 ? rx.session.toString(16).padStart(4, '0') : '',
    k,
    symbolSize,
    received,
    decoded: rx.decodedSymbols,
    progress: k ? Math.min(rx.complete ? 1 : 0.99, received / needed) : 0,
    eta: freshPerSec > 0 ? Math.max(0, (needed - received) / freshPerSec) : null,
    meta: rx.meta ? { name: rx.meta.name, size: rx.meta.size, sha256: toHex(rx.meta.sha256) } : null,
    totals: { ...totals, elapsed },
    resets: rx.resets,
    complete: rx.complete,
  };
  post({ type: 'stats', stats });

  if (rx.complete && !finished) {
    finished = true;
    const f = await rx.finish();
    const buf = f.bytes.buffer as ArrayBuffer;
    post(
      {
        type: 'file',
        name: f.meta.name,
        bytes: buf,
        sha256: toHex(f.sha256),
        expected: toHex(f.meta.sha256),
        verified: f.verified,
        seconds: elapsed,
      },
      [buf],
    );
  }
  post({ type: 'idle' });
};

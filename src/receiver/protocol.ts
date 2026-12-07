import type { Pt } from '../core/homography.ts';
import type { FrameConfig } from '../core/layout.ts';

export type WorkerIn =
  | { type: 'frame'; videoFrame?: VideoFrame; bitmap?: ImageBitmap; buffer?: ArrayBuffer; width?: number; height?: number }
  | { type: 'reset' };

export interface Stats {
  found: boolean;
  reason: string;
  candidates: number;
  quad?: Pt[];
  imgW: number;
  imgH: number;
  cfg?: FrameConfig;
  blockBytes?: number;
  payloadBytes?: number;
  module?: number;
  palette?: [number, number, number][];
  ambiguity?: number;
  ms: { prep: number; detect: number; sample: number; total: number; worker: number; copy: number };
  /** How frames reach the decoder, e.g. 'VideoFrame NV12'. */
  source: string;
  blocksFixedPerSec: number;
  bytesFixedPerSec: number;
  decodeFps: number;
  foundRate: number;
  okPerSec: number;
  badPerSec: number;
  frameOk: number;
  frameBad: number;
  kbps: number;
  avgKbps: number;
  session: string;
  k: number;
  symbolSize: number;
  received: number;
  decoded: number;
  progress: number;
  eta: number | null;
  meta: { name: string; size: number; sha256: string } | null;
  totals: { frames: number; found: number; ok: number; bad: number; elapsed: number };
  resets: number;
  complete: boolean;
}

export type WorkerOut =
  | { type: 'stats'; stats: Stats }
  | { type: 'idle' }
  | { type: 'need-imagedata' }
  | { type: 'need-fallback'; reason: string }
  | { type: 'file'; name: string; bytes: ArrayBuffer; sha256: string; expected: string; verified: boolean; seconds: number };

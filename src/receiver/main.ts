import { setupOffline } from '../pwa.ts';
import type { Stats, WorkerIn, WorkerOut } from './protocol.ts';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const video = $<HTMLVideoElement>('video');
const overlay = $<HTMLCanvasElement>('overlay');
const big = $('big');
const fill = $('fill');
const diag = $<HTMLPreElement>('diag');
const paletteEl = $('palette');
const startBtn = $<HTMLButtonElement>('startcam');
const doneEl = $('done');

const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
let busy = false;
type Mode = 'videoframe' | 'bitmap' | 'imagedata';
const canBitmap = typeof createImageBitmap === 'function' && typeof OffscreenCanvas !== 'undefined';
let mode: Mode = typeof VideoFrame === 'function' ? 'videoframe' : canBitmap ? 'bitmap' : 'imagedata';
function fallback(why: string) {
  const next: Mode = mode === 'videoframe' && canBitmap ? 'bitmap' : 'imagedata';
  logError(`capture ${mode} → ${next}: ${why}`);
  mode = next;
}
let track: MediaStreamTrack | null = null;
let last: Stats | null = null;
let received: { name: string; bytes: ArrayBuffer; sha256: string; expected: string; verified: boolean; seconds: number } | null = null;
let camFrames = 0;
let camFps = 0;
let camFpsT = performance.now();
let sentFrames = 0;
let captureMs = 0;
let errors: string[] = [];
let stopped = false;
let showDiag = true;

const scratch = document.createElement('canvas');
const sctx = scratch.getContext('2d', { willReadFrequently: true })!;

function send(m: WorkerIn, t: Transferable[] = []) {
  worker.postMessage(m, t);
}

async function pump() {
  if (busy || stopped || video.readyState < 2 || !video.videoWidth) return;
  busy = true;
  const t = performance.now();
  try {
    if (mode === 'videoframe') {
      const videoFrame = new VideoFrame(video);
      send({ type: 'frame', videoFrame }, [videoFrame]);
    } else if (mode === 'bitmap') {
      const bitmap = await createImageBitmap(video);
      send({ type: 'frame', bitmap }, [bitmap]);
    } else {
      const w = video.videoWidth;
      const h = video.videoHeight;
      if (scratch.width !== w || scratch.height !== h) {
        scratch.width = w;
        scratch.height = h;
      }
      sctx.drawImage(video, 0, 0, w, h);
      const img = sctx.getImageData(0, 0, w, h);
      send({ type: 'frame', buffer: img.data.buffer, width: w, height: h }, [img.data.buffer]);
    }
    sentFrames++;
    captureMs = captureMs * 0.9 + (performance.now() - t) * 0.1;
  } catch (e) {
    busy = false;
    if (mode !== 'imagedata') fallback(e instanceof Error ? e.message : String(e));
    else logError(e);
  }
}

function logError(e: unknown) {
  const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  errors.push(msg);
  if (errors.length > 10) errors.shift();
  console.error(e);
}

worker.onmessage = (e: MessageEvent<WorkerOut>) => {
  const m = e.data;
  if (m.type === 'idle') {
    busy = false;
  } else if (m.type === 'need-imagedata') {
    mode = 'imagedata';
  } else if (m.type === 'need-fallback') {
    fallback(m.reason);
  } else if (m.type === 'stats') {
    last = m.stats;
    render(m.stats);
  } else if (m.type === 'file') {
    received = m;
    showDone();
  }
};
worker.onerror = (e) => logError(e.message);

function onVideoFrame() {
  camFrames++;
  const t = performance.now();
  if (t - camFpsT > 1000) {
    camFps = (camFrames * 1000) / (t - camFpsT);
    camFrames = 0;
    camFpsT = t;
  }
  pump();
  if ('requestVideoFrameCallback' in video) video.requestVideoFrameCallback(onVideoFrame);
  else requestAnimationFrame(onVideoFrame);
}

async function startCamera() {
  startBtn.disabled = true;
  const attempts: MediaTrackConstraints[] = [
    { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 60 } },
    { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
    { facingMode: { ideal: 'environment' } },
    {},
  ];
  let stream: MediaStream | null = null;
  for (const c of attempts) {
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: c, audio: false });
      break;
    } catch (e) {
      logError(e);
    }
  }
  if (!stream) {
    const denied = errors.some((e) => e.startsWith('NotAllowedError'));
    big.textContent = !window.isSecureContext
      ? 'Camera needs HTTPS'
      : denied
        ? 'Camera blocked: allow camera access for this site, then tap Start camera'
        : 'Camera unavailable';
    startBtn.hidden = false;
    startBtn.disabled = false;
    return;
  }
  track = stream.getVideoTracks()[0];
  try {
    await track.applyConstraints({ advanced: [{ focusMode: 'continuous' } as MediaTrackConstraintSet] });
  } catch {
    /* not supported */
  }
  video.srcObject = stream;
  await video.play().catch(logError);
  startBtn.hidden = true;
  camFrames = 0;
  camFpsT = performance.now();
  big.textContent = 'Point at the screen';
  try {
    await (navigator as Navigator & { wakeLock?: { request(t: string): Promise<unknown> } }).wakeLock?.request('screen');
  } catch {
    /* optional */
  }
  onVideoFrame();
}

// ---------- rendering ----------

function fmtBytes(n: number): string {
  return n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(2)} MB`;
}

function videoRect() {
  const cw = overlay.clientWidth;
  const ch = overlay.clientHeight;
  const vw = video.videoWidth || 1;
  const vh = video.videoHeight || 1;
  const s = Math.min(cw / vw, ch / vh);
  return { s, ox: (cw - vw * s) / 2, oy: (ch - vh * s) / 2 };
}

function drawOverlay(s: Stats) {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(overlay.clientWidth * dpr);
  const h = Math.round(overlay.clientHeight * dpr);
  if (overlay.width !== w || overlay.height !== h) {
    overlay.width = w;
    overlay.height = h;
  }
  const g = overlay.getContext('2d')!;
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, w, h);
  if (!s.quad) return;
  // Raw camera frames can arrive in sensor orientation; decoding doesn't care, the outline would be wrong.
  if (video.videoWidth && s.imgW > s.imgH !== video.videoWidth > video.videoHeight) return;
  const r = videoRect();
  const sx = (r.s * dpr * (video.videoWidth || s.imgW)) / s.imgW;
  g.setTransform(sx, 0, 0, sx, r.ox * dpr, r.oy * dpr);
  g.lineWidth = 3 / sx;
  g.strokeStyle = s.found ? (s.frameBad === 0 ? '#3ddc84' : '#f2c14e') : '#ff5a5a';
  g.beginPath();
  s.quad.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
  g.closePath();
  g.stroke();
  g.fillStyle = g.strokeStyle;
  g.font = `${14 / sx}px ui-monospace, monospace`;
  ['TL', 'TR', 'BR', 'BL'].forEach((lab, i) => {
    const [x, y] = s.quad![i];
    g.beginPath();
    g.arc(x, y, 6 / sx, 0, Math.PI * 2);
    g.fill();
    if (s.found) g.fillText(lab, x + 8 / sx, y - 8 / sx);
  });
}

function render(s: Stats) {
  drawOverlay(s);
  if (received) return;
  if (s.k && s.received) {
    const got = Math.min(s.received * s.symbolSize, s.meta?.size ?? s.k * s.symbolSize);
    big.textContent = `${fmtBytes(got)} · ${s.kbps.toFixed(1)} KB/s`;
  } else big.textContent = s.found ? 'Locked on, reading…' : 'Point at the screen';
  fill.style.width = `${(s.progress * 100).toFixed(1)}%`;

  if (showDiag) diag.textContent = diagText(s);
  paletteEl.replaceChildren(
    ...(s.palette ?? []).map(([r, g, b]) => {
      const d = document.createElement('div');
      d.style.background = `rgb(${r},${g},${b})`;
      return d;
    }),
  );
}

function diagText(s: Stats): string {
  const c = s.cfg;
  const eta = s.eta == null ? '–' : s.eta < 1 ? '<1 s' : `${s.eta.toFixed(0)} s`;
  return [
    `markers   ${s.found ? 'FOUND' : 'no'}${s.found ? '' : ` (${s.reason}, ${s.candidates} cand.)`}`,
    `camera    ${s.imgW}×${s.imgH} @ ${camFps ? camFps.toFixed(0) : "…"} fps`,
    `decode    ${s.decodeFps.toFixed(1)} fps · ${s.ms.worker.toFixed(0)} ms (copy ${s.ms.copy.toFixed(0)} / prep ${s.ms.prep.toFixed(0)} / det ${s.ms.detect.toFixed(0)} / read ${s.ms.sample.toFixed(0)})`,
    `source    ${s.source}`,
    `lock      ${(s.foundRate * 100).toFixed(0)}% of frames${s.module ? ` · cell ≈ ${s.module.toFixed(1)} px` : ''}`,
    `blocks/s  ${s.okPerSec.toFixed(0)} ok · ${s.badPerSec.toFixed(0)} CRC fail · ${s.blocksFixedPerSec.toFixed(0)} repaired (${s.bytesFixedPerSec.toFixed(0)} B/s) · frame ${s.frameOk}/${s.frameOk + s.frameBad}`,
    c ? `code      ${c.w}×${c.h} · ${1 << c.bpc} col · ${c.tileCols}×${c.tileRows} blocks · ${s.payloadBytes} B · ECC ${['off', '6%', '12%', '20%'][c.ecc]}` : 'code      –',
    s.ambiguity != null ? `colour    ambiguity ${s.ambiguity.toFixed(2)} (0 clean, 1 coin-flip)` : 'colour    –',
    `file      ${s.meta ? `${s.meta.name} · ${fmtBytes(s.meta.size)}` : s.k ? 'waiting for metadata' : '–'}`,
    `progress  ${(s.progress * 100).toFixed(1)}% · ${s.received}/${s.k} symbols (${s.decoded} solved)`,
    `rate      ${s.kbps.toFixed(1)} KB/s now · ${s.avgKbps.toFixed(1)} KB/s avg · ETA ${eta}`,
  ].join('\n');
}

// ---------- results ----------

const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  txt: 'text/plain', md: 'text/markdown', pdf: 'application/pdf', json: 'application/json', zip: 'application/zip',
};
function mimeOf(name: string): string {
  return MIME[name.split('.').pop()?.toLowerCase() ?? ''] ?? 'application/octet-stream';
}

let objectUrl = '';
function showDone() {
  if (!received) return;
  const r = received;
  const type = mimeOf(r.name);
  const blob = new Blob([r.bytes], { type });
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = URL.createObjectURL(blob);
  $('donetitle').textContent = r.verified ? 'Received ✓' : 'Received, but the hash does not match';
  const img = $<HTMLImageElement>('preview');
  img.hidden = !type.startsWith('image/');
  if (!img.hidden) img.src = objectUrl;
  const kbps = r.seconds > 0 ? r.bytes.byteLength / 1024 / r.seconds : 0;
  $('doneinfo').textContent = `${r.name} · ${fmtBytes(r.bytes.byteLength)} in ${r.seconds.toFixed(1)} s (${kbps.toFixed(1)} KB/s)\nSHA-256 ${r.verified ? 'verified' : 'MISMATCH'}: ${r.sha256.slice(0, 32)}…`;
  big.textContent = `${fmtBytes(r.bytes.byteLength)} · done`;
  fill.style.width = '100%';
  const file = new File([blob], r.name, { type });
  const shareBtn = $<HTMLButtonElement>('share');
  shareBtn.hidden = !(navigator.canShare && navigator.canShare({ files: [file] }));
  shareBtn.onclick = () => navigator.share({ files: [file], title: r.name }).catch(logError);
  $('save').onclick = () => {
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = r.name;
    document.body.append(a);
    a.click();
    a.remove();
  };
  doneEl.hidden = false;
}

$('again').addEventListener('click', () => {
  received = null;
  doneEl.hidden = true;
  send({ type: 'reset' });
});

// ---------- debug report ----------

function report(): string {
  const s = last;
  const settings = track?.getSettings?.() ?? {};
  const lines = [
    `Lumicast receiver debug report · ${new Date().toISOString()}`,
    `build: ${import.meta.env.MODE}`,
    `ua: ${navigator.userAgent}`,
    `screen: ${screen.width}×${screen.height} @${window.devicePixelRatio}x · viewport ${innerWidth}×${innerHeight}`,
    `camera: ${track?.label ?? 'none'} · settings ${JSON.stringify(settings)}`,
    `capture: mode ${mode} · ${captureMs.toFixed(1)} ms/frame · sent ${sentFrames} · cam ${camFps.toFixed(1)} fps`,
  ];
  if (s) {
    lines.push('--- live ---', diagText(s));
    lines.push(`palette seen: ${(s.palette ?? []).map((p) => `(${p.join(',')})`).join(' ')}`);
    lines.push(`quad: ${(s.quad ?? []).map(([x, y]) => `(${x.toFixed(1)},${y.toFixed(1)})`).join(' ')}`);
    lines.push(`session ${s.session} · K ${s.k} · symbol ${s.symbolSize} B · resets ${s.resets}`);
    lines.push(`totals: ${JSON.stringify(s.totals)}`);
    if (s.meta) lines.push(`meta: ${JSON.stringify(s.meta)}`);
  }
  if (received)
    lines.push(`--- result ---`, `${received.name} ${received.bytes.byteLength} B in ${received.seconds.toFixed(2)} s · verified ${received.verified}`, `sha256 ${received.sha256}`, `expected ${received.expected}`);
  if (errors.length) lines.push('--- errors ---', ...errors);
  return lines.join('\n');
}

async function copyReport(btn: HTMLButtonElement) {
  const text = report();
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  const old = btn.textContent;
  btn.textContent = 'Copied';
  setTimeout(() => (btn.textContent = old), 1200);
}

startBtn.addEventListener('click', startCamera);
$<HTMLButtonElement>('copy').addEventListener('click', (e) => copyReport(e.currentTarget as HTMLButtonElement));
$<HTMLButtonElement>('copy2').addEventListener('click', (e) => copyReport(e.currentTarget as HTMLButtonElement));
$<HTMLButtonElement>('diagtoggle').addEventListener('click', (e) => {
  showDiag = !showDiag;
  diag.hidden = !showDiag;
  paletteEl.hidden = !showDiag;
  (e.currentTarget as HTMLButtonElement).textContent = showDiag ? 'Hide stats' : 'Show stats';
});
document.addEventListener('visibilitychange', () => {
  stopped = document.hidden;
});

if (!navigator.mediaDevices?.getUserMedia) {
  big.textContent = window.isSecureContext ? 'No camera API in this browser' : 'Open this page over HTTPS';
  startBtn.disabled = true;
} else {
  // Start straight away; the button stays as a fallback if the browser wants a tap.
  big.textContent = 'Starting camera…';
  startCamera();
}

setupOffline();

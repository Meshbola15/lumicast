import { setupOffline } from '../pwa.ts';
import { FrameEncoder, PALETTES, cellsToRGBA } from '../core/encoder.ts';
import { QUIET, configError, getLayout, type FrameConfig } from '../core/layout.ts';
import { sha256, toHex } from '../core/util.ts';
import { makeSampleImage } from './sample.ts';

const GRIDS: [number, number][] = [[64, 36], [80, 46], [96, 54], [112, 64], [128, 72], [144, 82], [160, 90], [192, 108]];

interface Settings {
  grid: string; // "96x54"
  palette: string;
  hold: number;
  tcols: number;
  trows: number;
  /** Target frames per second when hold = 0 (auto). */
  fps: number;
  /** Reed–Solomon level 0..3 (off, 6%, 12%, 20% of each block). */
  ecc: number;
}

const PRESETS: Record<string, { label: string; s: Omit<Settings, 'hold'> }> = {
  reliable: { label: 'Reliable', s: { grid: '96x54', palette: 'cmyk', tcols: 4, trows: 3, fps: 15, ecc: 1 } },
  fast: { label: 'Fast', s: { grid: '128x72', palette: 'cube', tcols: 4, trows: 4, fps: 15, ecc: 1 } },
  turbo: { label: 'Turbo (needs a good camera)', s: { grid: '160x90', palette: 'cube', tcols: 5, trows: 4, fps: 20, ecc: 1 } },
};

const DEFAULTS: Settings = { grid: '96x54', palette: 'cmyk', hold: 0, tcols: 4, trows: 3, fps: 15, ecc: 1 };

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const els = {
  speed: $<HTMLSelectElement>('speed'),
  ecc: $<HTMLSelectElement>('ecc'),
  grid: $<HTMLSelectElement>('grid'),
  palette: $<HTMLSelectElement>('palette'),
  hold: $<HTMLInputElement>('hold'),
  tcols: $<HTMLInputElement>('tcols'),
  trows: $<HTMLInputElement>('trows'),
  capacity: $<HTMLPreElement>('capacity'),
  file: $<HTMLInputElement>('file'),
  drop: $('drop'),
  sample: $<HTMLButtonElement>('sample'),
  fileinfo: $('fileinfo'),
  start: $<HTMLButtonElement>('start'),
  setup: $('setup'),
  stage: $('stage'),
  canvas: $<HTMLCanvasElement>('canvas'),
  hud: $('hud'),
};

for (const [w, h] of GRIDS) els.grid.add(new Option(`${w} × ${h}`, `${w}x${h}`));
for (const [k, p] of Object.entries(PALETTES)) els.palette.add(new Option(p.label, k));
for (const [k, p] of Object.entries(PRESETS)) els.speed.add(new Option(p.label, k));
els.speed.add(new Option('Custom', 'custom'));

function presetOf(s: Settings): string {
  for (const [k, p] of Object.entries(PRESETS))
    if (s.hold === 0 && (Object.keys(p.s) as (keyof typeof p.s)[]).every((f) => p.s[f] === s[f])) return k;
  return 'custom';
}

function loadSettings(): Settings {
  const s = { ...DEFAULTS };
  try {
    Object.assign(s, JSON.parse(localStorage.getItem('lumicast.send') || '{}'));
  } catch {
    /* ignore */
  }
  const q = new URLSearchParams(location.search);
  for (const k of Object.keys(DEFAULTS) as (keyof Settings)[]) {
    const v = q.get(k);
    if (v != null) (s as unknown as Record<string, string | number>)[k] = typeof DEFAULTS[k] === 'number' ? Number(v) : v;
  }
  return s;
}

let settings = loadSettings();

function writeForm(s: Settings) {
  els.speed.value = presetOf(s);
  els.grid.value = s.grid;
  els.palette.value = s.palette;
  els.ecc.value = String(s.ecc);
  els.hold.value = String(s.hold);
  els.tcols.value = String(s.tcols);
  els.trows.value = String(s.trows);
}

function readForm(): Settings {
  return {
    grid: els.grid.value,
    palette: els.palette.value,
    hold: Math.max(0, Math.min(30, Math.round(Number(els.hold.value)) || 0)),
    tcols: Math.max(1, Math.min(8, Number(els.tcols.value) || 1)),
    trows: Math.max(1, Math.min(8, Number(els.trows.value) || 1)),
    fps: settings.fps,
    ecc: Math.max(0, Math.min(3, Number(els.ecc.value) || 0)),
  };
}

function toConfig(s: Settings): FrameConfig {
  const [w, h] = s.grid.split('x').map(Number);
  return { w, h, bpc: PALETTES[s.palette].bpc, tileCols: s.tcols, tileRows: s.trows, ecc: s.ecc };
}

let refreshHz = 60;

/** Refreshes each frame is held for; 0 in settings means auto (~15 fps). */
function effectiveHold(s: Settings): number {
  return s.hold || Math.max(1, Math.round(refreshHz / s.fps));
}

function describe(s: Settings): { text: string; ok: boolean } {
  const cfg = toConfig(s);
  const err = configError(cfg);
  if (err) return { text: `Invalid: ${err}`, ok: false };
  try {
    const L = getLayout(cfg);
    const hold = effectiveHold(s);
    const fps = refreshHz / hold;
    const perFrame = L.numBlocks * L.payloadBytes;
    const k = file ? Math.ceil(file.bytes.length / L.payloadBytes) : 0;
    const lines = [
      `${cfg.w}×${cfg.h} cells · ${L.n} colours (${cfg.bpc} bit/cell) · ${L.numBlocks} blocks of ${L.cellsPerBlock} cells`,
      `block: ${L.blockBytes} B = 8 header + ${L.payloadBytes} payload + 4 CRC + ${L.rs.parity} Reed–Solomon (fixes up to ${L.rs.nsym.reduce((a, b) => a + b / 2, 0)} bad bytes)`,
      `display ≈ ${refreshHz.toFixed(0)} Hz · hold ${hold}${s.hold ? '' : ' (auto)'} → ${fps.toFixed(1)} frames/s · ${perFrame} B payload/frame`,
      `raw ceiling ≈ ${((perFrame * fps) / 1024).toFixed(1)} KB/s (before camera losses)`,
    ];
    if (file) lines.push(`file: ${k} symbols · ideal ≈ ${((k * 1.03) / L.numBlocks / fps).toFixed(1)} s`);
    return { text: lines.join('\n'), ok: true };
  } catch (e) {
    return { text: `Invalid: ${(e as Error).message}`, ok: false };
  }
}

function refresh() {
  settings = readForm();
  els.speed.value = presetOf(settings);
  localStorage.setItem('lumicast.send', JSON.stringify(settings));
  const d = describe(settings);
  els.capacity.textContent = d.text;
  els.start.disabled = !file || !d.ok;
}

writeForm(settings);
for (const el of [els.grid, els.palette, els.hold, els.tcols, els.trows, els.ecc]) el.addEventListener('input', refresh);
els.speed.addEventListener('input', () => {
  const p = PRESETS[els.speed.value];
  if (!p) return;
  settings = { ...p.s, hold: 0 };
  writeForm(settings);
  refresh();
});

// ---------- file input ----------

interface LoadedFile {
  name: string;
  bytes: Uint8Array;
  sha: Uint8Array;
}
let file: LoadedFile | null = null;

async function setFile(name: string, bytes: Uint8Array) {
  const sha = await sha256(bytes);
  file = { name, bytes, sha };
  els.fileinfo.textContent = `${name} · ${fmtBytes(bytes.length)} · sha256 ${toHex(sha).slice(0, 16)}…`;
  els.fileinfo.classList.toggle('muted', name === 'lumicast-sample.jpg');
  refresh();
// Preload a sample so the first visit can start transmitting immediately.
makeSampleImage().then((b) => (file ? undefined : setFile('lumicast-sample.jpg', b)));
}

function fmtBytes(n: number): string {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(2)} MB`;
}

els.file.addEventListener('change', async () => {
  const f = els.file.files?.[0];
  if (f) await setFile(f.name, new Uint8Array(await f.arrayBuffer()));
});
els.drop.addEventListener('dragover', (e) => {
  e.preventDefault();
  els.drop.classList.add('over');
});
els.drop.addEventListener('dragleave', () => els.drop.classList.remove('over'));
els.drop.addEventListener('drop', async (e) => {
  e.preventDefault();
  els.drop.classList.remove('over');
  const f = e.dataTransfer?.files?.[0];
  if (f) await setFile(f.name, new Uint8Array(await f.arrayBuffer()));
});
els.sample.addEventListener('click', async () => {
  const bytes = await makeSampleImage();
  await setFile('lumicast-sample.jpg', bytes);
});

// ---------- refresh-rate probe ----------

(function probeRefresh() {
  let last = 0;
  const dts: number[] = [];
  const tick = (t: number) => {
    if (last) dts.push(t - last);
    last = t;
    if (dts.length < 90) requestAnimationFrame(tick);
    else {
      dts.sort((a, b) => a - b);
      refreshHz = 1000 / dts[dts.length >> 1];
      refresh();
// Preload a sample so the first visit can start transmitting immediately.
makeSampleImage().then((b) => (file ? undefined : setFile('lumicast-sample.jpg', b)));
    }
  };
  requestAnimationFrame(tick);
})();

// ---------- playback ----------

let playing = false;
let paused = false;
let hudVisible = true;
let hudTimer = 0;

function start() {
  if (!file) return;
  const cfg = toConfig(settings);
  const palette = PALETTES[settings.palette].colors;
  const session = (Math.random() * 0xffff) | 0;
  const enc = new FrameEncoder({ bytes: file.bytes, meta: { size: file.bytes.length, sha256: file.sha, name: file.name } }, cfg, session);
  const L = enc.layout;

  els.setup.hidden = true;
  els.stage.hidden = false;
  document.documentElement.requestFullscreen?.().catch(() => {});

  const grid = document.createElement('canvas');
  grid.width = cfg.w;
  grid.height = cfg.h;
  const gctx = grid.getContext('2d')!;
  const gimg = gctx.createImageData(cfg.w, cfg.h);
  const ctx = els.canvas.getContext('2d', { alpha: false })!;

  const hold = effectiveHold(settings);
  let refreshes = 0;
  let lastT = 0;
  let hz = refreshHz;
  let frames = 0;
  const t0 = performance.now();
  playing = true;
  paused = false;

  const draw = () => {
    const dpr = window.devicePixelRatio || 1;
    const cw = Math.round(window.innerWidth * dpr);
    const ch = Math.round(window.innerHeight * dpr);
    if (els.canvas.width !== cw || els.canvas.height !== ch) {
      els.canvas.width = cw;
      els.canvas.height = ch;
    }
    const cell = Math.max(1, Math.floor(Math.min(cw / (cfg.w + 2 * QUIET), ch / (cfg.h + 2 * QUIET))));
    const ox = Math.floor((cw - cfg.w * cell) / 2);
    const oy = Math.floor((ch - cfg.h * cell) / 2);
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, cw, ch);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(grid, ox, oy, cfg.w * cell, cfg.h * cell);
    return cell;
  };

  let cellPx = 0;
  const loop = (t: number) => {
    if (!playing) return;
    if (lastT) hz = hz * 0.95 + (1000 / Math.max(1, t - lastT)) * 0.05;
    lastT = t;
    if (!paused && refreshes % hold === 0) {
      cellsToRGBA(enc.next(), palette, gimg.data);
      gctx.putImageData(gimg, 0, 0);
      cellPx = draw();
      frames++;
    }
    refreshes++;
    if (refreshes % 15 === 0) {
      const secs = (performance.now() - t0) / 1000;
      els.hud.textContent = [
        `${file!.name} · ${fmtBytes(file!.bytes.length)} · K=${enc.k} symbols · session ${session.toString(16).padStart(4, '0')}`,
        `${cfg.w}×${cfg.h} · ${L.n} colours · ${L.numBlocks} blocks × ${L.payloadBytes} B · ECC ${['off', '6%', '12%', '20%'][cfg.ecc]} · cell ${cellPx}px`,
        `hold ${hold} @ ${hz.toFixed(0)} Hz → ${(frames / secs).toFixed(1)} fps · frame ${enc.frameNo} · ESI ${enc.esi}${paused ? ' · PAUSED' : ''}`,
      ].join('\n');
    }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  window.addEventListener('resize', () => (cellPx = draw()));
  showHud();
}

function stop() {
  playing = false;
  els.stage.hidden = true;
  els.setup.hidden = false;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
}

function showHud() {
  els.hud.classList.toggle('hidden', !hudVisible);
  els.stage.classList.add('showcursor');
  clearTimeout(hudTimer);
  hudTimer = window.setTimeout(() => els.stage.classList.remove('showcursor'), 2000);
}

els.start.addEventListener('click', start);
els.stage.addEventListener('mousemove', showHud);
els.stage.addEventListener('dblclick', stop);
window.addEventListener('keydown', (e) => {
  if (!playing) return;
  if (e.key === 'Escape') stop();
  else if (e.key === ' ') {
    paused = !paused;
    e.preventDefault();
  } else if (e.key === 'h' || e.key === 'H') {
    hudVisible = !hudVisible;
    showHud();
  }
});
refresh();
// Preload a sample so the first visit can start transmitting immediately.
makeSampleImage().then((b) => (file ? undefined : setFile('lumicast-sample.jpg', b)));

setupOffline();

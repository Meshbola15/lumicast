// Real-browser end-to-end test. Usage: npm run e2e  (builds, serves dist, drives Chromium with a fake camera)
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { chromium } from 'playwright-core';
import { decodeFrame } from '../../src/core/decoder.ts';
const BASE = process.argv[2] ?? 'https://localhost:4173';
const exe = process.env.CHROME_PATH ?? findChromium();
const browser = await chromium.launch({
  executablePath: exe,
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-video-capture=${new URL('./code.y4m', import.meta.url).pathname}`],
});
const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 720 } });
const errs: string[] = [];
let fail = false;
const check = (ok: boolean, msg: string) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`); if (!ok) fail = true; };

// ---- receiver ----
const rp = await ctx.newPage();
rp.on('console', (m) => m.type() === 'error' && errs.push('receiver: ' + m.text()));
rp.on('pageerror', (e) => errs.push('receiver pageerror: ' + e.message));
await rp.goto(`${BASE}/receive.html`);
check(!(await rp.isVisible('#done')), 'result panel hidden on load');
const t0 = Date.now();
let ok = false;
try { await rp.waitForSelector('#done', { state: 'visible', timeout: 60000 }); ok = true; } catch {}
check(ok, `file received via fake camera (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
console.log('   title:', await rp.textContent('#donetitle'));
console.log('   info :', (await rp.textContent('#doneinfo'))?.replace(/\n/g, ' | '));
check((await rp.textContent('#donetitle'))?.includes('✓') ?? false, 'SHA-256 verified');
check(/source +VideoFrame/.test((await rp.textContent('#diag')) ?? ''), 'camera frames decoded via WebCodecs VideoFrame');
console.log('   diag :\n' + (await rp.textContent('#diag'))?.split('\n').map((l) => '      ' + l).join('\n'));

// ---- sender ----
const sp = await ctx.newPage();
sp.on('console', (m) => m.type() === 'error' && errs.push('sender: ' + m.text()));
sp.on('pageerror', (e) => errs.push('sender pageerror: ' + e.message));
await sp.goto(`${BASE}/send.html`);
check(!(await sp.isVisible('#stage')), 'sender stage hidden on load');
await sp.waitForSelector('#start:not([disabled])', { timeout: 10000 });
check(true, 'sample preloaded, Start enabled: ' + (await sp.textContent('#fileinfo')));
for (const preset of ['reliable', 'fast', 'turbo']) {
  await sp.selectOption('#speed', preset);
  await sp.click('#start');
  await sp.waitForTimeout(400);
  const px = await sp.evaluate(() => {
    const c = document.getElementById('canvas') as HTMLCanvasElement;
    const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height);
    let s = ''; const b = d.data; for (let i = 0; i < b.length; i += 32768) s += String.fromCharCode(...b.subarray(i, i + 32768));
    return { w: c.width, h: c.height, b64: btoa(s) };
  });
  const r = decodeFrame({ data: new Uint8Array(Buffer.from(px.b64, 'base64')), width: px.w, height: px.h });
  check(r.found && r.blocksBad === 0 && r.blocksOk > 0, `${preset}: screen capture decodes (${r.cfg?.w}x${r.cfg?.h}, ${r.blocksOk} ok / ${r.blocksBad} bad)`);
  await sp.keyboard.press('Escape');
  await sp.waitForTimeout(200);
}
await sp.screenshot({ path: new URL('./sender-setup.png', import.meta.url).pathname });
check(errs.length === 0, 'no console errors' + (errs.length ? ':\n   ' + errs.join('\n   ') : ''));
await browser.close();
process.exit(fail ? 1 : 0);

function findChromium(): string {
  // Use a Chromium that Playwright has already downloaded (npx playwright install chromium).
  const root = `${homedir()}/Library/Caches/ms-playwright`;
  const dirs = readdirSync(root).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse();
  for (const d of dirs) {
    const p = `${root}/${d}/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`;
    if (existsSync(p)) return p;
  }
  throw new Error('No Chromium found: set CHROME_PATH or run `npx playwright install chromium`');
}

// Registers the service worker (production builds only) so the app works offline,
// and reports whether this device can now run Lumicast with no network.

export function setupOffline(statusEl?: HTMLElement | null): void {
  const set = (t: string) => {
    if (statusEl) statusEl.textContent = t;
  };
  if (!import.meta.env.PROD) {
    set('Dev server: offline mode is enabled in the built app (npm run build && npm run preview).');
    return;
  }
  if (!('serviceWorker' in navigator)) {
    set('This browser cannot save Lumicast for offline use.');
    return;
  }
  // When a new version takes over, reload once so the page matches its assets.
  const hadController = !!navigator.serviceWorker.controller;
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController && !reloaded) {
      reloaded = true;
      location.reload();
    }
  });
  navigator.serviceWorker
    .register('./sw.js', { updateViaCache: 'none' })
    .then(async () => {
      await navigator.serviceWorker.ready;
      set('✓ Saved for offline use: Lumicast now works in airplane mode on this device.');
    })
    .catch(() => set('Could not enable offline mode.'));
}

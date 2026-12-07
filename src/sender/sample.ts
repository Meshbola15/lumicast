// A small generated PNG so anyone can try a transfer without picking a file.

export async function makeSampleImage(): Promise<Uint8Array> {
  const w = 240;
  const h = 160;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d')!;
  const grad = g.createLinearGradient(0, 0, w, h);
  grad.addColorStop(0, '#13111c');
  grad.addColorStop(1, '#2b1d3a');
  g.fillStyle = grad;
  g.fillRect(0, 0, w, h);
  // a few soft rings of light
  for (let i = 0; i < 7; i++) {
    const x = 30 + i * 32;
    const y = 80 + Math.sin(i * 0.9) * 34;
    const r = g.createRadialGradient(x, y, 0, x, y, 46);
    const hue = 30 + i * 40;
    r.addColorStop(0, `hsla(${hue}, 90%, 65%, 0.9)`);
    r.addColorStop(1, `hsla(${hue}, 90%, 65%, 0)`);
    g.fillStyle = r;
    g.fillRect(0, 0, w, h);
  }
  g.fillStyle = '#fff';
  g.font = '600 26px system-ui, sans-serif';
  g.textAlign = 'center';
  g.fillText('Lumicast', w / 2, h / 2 + 4);
  g.font = '11px system-ui, sans-serif';
  g.fillStyle = '#ffffffb0';
  g.fillText('sent with light · ' + new Date().toISOString().slice(0, 19).replace('T', ' '), w / 2, h / 2 + 24);
  const blob = await new Promise<Blob>((res) => c.toBlob((b) => res(b!), 'image/jpeg', 0.82));
  return new Uint8Array(await blob.arrayBuffer());
}

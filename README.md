# Lumicast

Send a file from a screen to a phone camera using light only: no Wi-Fi, Bluetooth or internet between the devices. The sender plays a full-screen animated colour code (not a QR code); the phone films it and rebuilds the file.

> Status: milestone 1 (works end-to-end, function over looks). Speeds will be documented once measured on real hardware.

## Try it locally

```sh
npm install
npm run cert   # one-time: HTTPS certificate via mkcert (phones need HTTPS for the camera)
npm run dev
```

- **Laptop:** open `https://localhost:5173/send.html`, keep the sample image or drop a file, press **Start transmitting**.
- **Phone (same Wi-Fi):** open `https://<your-laptop-ip>:5173/receive.html` (`npm run cert` prints the address), accept the certificate warning, tap **Start camera** and point it at the laptop screen.

## How it works (short version)

- **Frame:** a grid of coloured cells (default 96×54, 4 colours = 2 bits/cell). Four corner finder patterns locate the code and fix perspective; a black/white format field in the corners tells the receiver the grid size, colour count and block layout; calibration rows at the top and bottom show every palette colour, so cells are classified relative to this screen and this camera rather than by absolute RGB.
- **Blocks:** each frame is split into independent tiles, each carrying one packet (header + payload + CRC32), protected by interleaved Reed–Solomon codes (0/6/12/20% repair data) so a few misread cells are corrected instead of losing the block. A frame torn by rolling shutter still yields its intact blocks.
- **Fountain code:** packets are LT-coded (robust soliton) so the phone can start at any time and every good block helps. The decoder peels and falls back to Gaussian elimination, so it needs only about 1–3% more symbols than the file size. Metadata (name, size, SHA-256) is repeated in the stream; the file is verified against the hash at the end.
- **Receiver:** raw camera frames (WebCodecs `VideoFrame`, YUV, no RGBA conversion; canvas fallback on older browsers) go to a Web Worker that binarises, finds the finders, computes a homography, reads the format and calibration, samples cell centres, classifies colours, checks CRCs and feeds the fountain decoder.

## Development

```sh
npm test       # unit + software round-trip tests (perspective, blur, noise, colour cast, rotation, torn & dropped frames)
npm run sim    # tuning bench: decode reliability vs. cell size, palette and image quality
npm run e2e    # real-browser test: Chromium with a fake camera playing a filmed code
npm run build  # static site in dist/
npm run deploy # tests, then publish dist/ to GitHub Pages
```

## License

MIT

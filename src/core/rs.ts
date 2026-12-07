// Reed–Solomon over GF(2^8) (primitive polynomial 0x11d, generator roots α^0..α^(nsym-1)).
// A codeword is [message..., parity...] with index 0 holding the highest-degree
// coefficient. Corrects up to floor(nsym/2) byte errors.

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
})();

function mul(a: number, b: number): number {
  return a && b ? EXP[LOG[a] + LOG[b]] : 0;
}
function div(a: number, b: number): number {
  if (b === 0) throw new Error('GF divide by zero');
  return a ? EXP[(LOG[a] + 255 - LOG[b]) % 255] : 0;
}
function pow(e: number): number {
  return EXP[((e % 255) + 255) % 255];
}

const genCache = new Map<number, Uint8Array>();
function generator(nsym: number): Uint8Array {
  let g = genCache.get(nsym);
  if (g) return g;
  let p = [1];
  for (let i = 0; i < nsym; i++) {
    // p(x) * (x - α^i), highest degree first
    const q = new Array(p.length + 1).fill(0);
    for (let j = 0; j < p.length; j++) {
      q[j] ^= p[j];
      q[j + 1] ^= mul(p[j], EXP[i]);
    }
    p = q;
  }
  g = Uint8Array.from(p);
  genCache.set(nsym, g);
  return g;
}

/** Parity bytes for `msg` (length nsym). */
export function rsEncode(msg: Uint8Array, nsym: number): Uint8Array {
  const gen = generator(nsym);
  const rem = new Uint8Array(nsym);
  for (let i = 0; i < msg.length; i++) {
    const coef = msg[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[nsym - 1] = 0;
    if (coef) for (let j = 0; j < nsym; j++) rem[j] ^= mul(gen[j + 1], coef);
  }
  return rem;
}

function syndromes(cw: Uint8Array, nsym: number): Uint8Array {
  const s = new Uint8Array(nsym);
  for (let i = 0; i < nsym; i++) {
    const x = EXP[i];
    let v = 0;
    for (let k = 0; k < cw.length; k++) v = mul(v, x) ^ cw[k];
    s[i] = v;
  }
  return s;
}

/**
 * Correct `cw` (message + parity) in place.
 * Returns the number of corrected bytes, or -1 if uncorrectable.
 */
export function rsDecode(cw: Uint8Array, nsym: number): number {
  const n = cw.length;
  const S = syndromes(cw, nsym);
  let any = false;
  for (let i = 0; i < nsym; i++) if (S[i]) {
    any = true;
    break;
  }
  if (!any) return 0;

  // Berlekamp–Massey (polynomials lowest degree first)
  let C = [1];
  let B = [1];
  let L = 0;
  let m = 1;
  let b = 1;
  for (let r = 0; r < nsym; r++) {
    let d = S[r];
    for (let i = 1; i <= L; i++) d ^= mul(C[i] ?? 0, S[r - i]);
    if (d === 0) {
      m++;
      continue;
    }
    const coef = div(d, b);
    const next = C.slice();
    while (next.length < B.length + m) next.push(0);
    for (let i = 0; i < B.length; i++) next[i + m] ^= mul(coef, B[i]);
    if (2 * L <= r) {
      B = C;
      L = r + 1 - L;
      b = d;
      m = 1;
    } else m++;
    C = next;
  }
  if (2 * L > nsym) return -1;
  const lam = C.slice(0, L + 1);

  // Chien search: error at array index k <=> Λ(α^-(n-1-k)) = 0
  const pos: number[] = [];
  for (let k = 0; k < n; k++) {
    const xinv = pow(-(n - 1 - k));
    let v = 0;
    for (let i = lam.length - 1; i >= 0; i--) v = mul(v, xinv) ^ lam[i];
    if (v === 0) pos.push(k);
  }
  if (pos.length !== L) return -1;

  // Forney: Ω = S·Λ mod x^nsym ; e = X·Ω(X^-1) / Λ'(X^-1)
  const omega = new Uint8Array(nsym);
  for (let i = 0; i < nsym; i++) for (let j = 0; j <= i && j < lam.length; j++) omega[i] ^= mul(S[i - j], lam[j]);
  for (const k of pos) {
    const e = n - 1 - k;
    const X = pow(e);
    const xinv = pow(-e);
    let om = 0;
    for (let i = nsym - 1; i >= 0; i--) om = mul(om, xinv) ^ omega[i];
    let dl = 0;
    for (let i = 1; i < lam.length; i += 2) dl ^= mul(lam[i], pow(-e * (i - 1)));
    if (dl === 0) return -1;
    cw[k] ^= mul(X, div(om, dl));
  }
  const S2 = syndromes(cw, nsym);
  for (let i = 0; i < nsym; i++) if (S2[i]) return -1;
  return pos.length;
}

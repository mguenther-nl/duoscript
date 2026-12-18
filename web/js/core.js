// DuoScript format and codec: Hamming(7,4), page geometry, slot layout, LZW, CRC.
// A JavaScript port of src/duoscript/format.py, lzw.py and codec.py. It must stay
// cell-for-cell compatible with the Python and C versions. See docs/SPEC.md.

export const BW = 28;        // block width in cells
export const BH = 40;        // block height in cells
export const F = 12;         // corner square size in cells
export const G = 2;          // separator width in cells: ruler + solid line
export const X0 = F + 1;     // column of the solid left line
export const Y0 = F + 1;     // row of the solid top line
export const SEED = 1992;    // seed of the codeword shuffle

export class DuoScriptError extends Error {}

// ---------------------------------------------------------------- Hamming(7,4)

export function hammingEncode(n) {
  const d1 = (n >> 3) & 1, d2 = (n >> 2) & 1, d3 = (n >> 1) & 1, d4 = n & 1;
  return [d1 ^ d2 ^ d4, d1 ^ d3 ^ d4, d1, d2 ^ d3 ^ d4, d2, d3, d4];
}

export const CODEWORDS = Array.from({ length: 16 }, (_, n) => hammingEncode(n));

// ---------------------------------------------------------------- geometry

export class Geometry {
  constructor(nbx, nby) {
    this.nbx = nbx; this.nby = nby;
    this.Wc = nbx * BW; this.Hc = nby * BH;
    this.Wd = nbx * BW + (nbx - 1) * G;
    this.Hd = nby * BH + (nby - 1) * G;
    this.W = X0 + 1 + this.Wd + F;
    this.H = Y0 + 1 + this.Hd + F;
  }
  toPageY(y) { return Y0 + 1 + Math.floor(y / BH) * (BH + G) + (y % BH); }
  toPageX(x) { return X0 + 1 + Math.floor(x / BW) * (BW + G) + (x % BW); }
  /** Centers of the four corner squares in page cells, [x, y]: TL, TR, BR, BL. */
  cornerCenters() {
    const c = F / 2;
    const left = X0 - F + c, top = Y0 - F + c;
    const right = X0 + 1 + this.Wd + c, bottom = Y0 + 1 + this.Hd + c;
    return [[left, top], [right, top], [right, bottom], [left, bottom]];
  }
}

// ---------------------------------------------------------------- slot layout

const layoutCache = new Map();

/** Spread every codeword over the four quadrants (2, 2, 2 and 1 bits). */
export function layout(nbx, nby) {
  const key = nbx + "x" + nby;
  if (layoutCache.has(key)) return layoutCache.get(key);
  const g = new Geometry(nbx, nby);
  const Hc = g.Hc, Wc = g.Wc, hy = Hc >> 1, hx = Wc >> 1;
  const quads = [];
  for (const [qy, qx] of [[0, 0], [0, 1], [1, 0], [1, 1]]) {
    const y0 = qy ? hy : 0, y1 = qy ? Hc : hy, x0 = qx ? hx : 0, x1 = qx ? Wc : hx;
    const q = [];
    if (y1 - y0 >= x1 - x0) { for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) q.push([y, x]); }
    else { for (let x = x0; x < x1; x++) for (let y = y0; y < y1; y++) q.push([y, x]); }
    quads.push(q);
  }
  const half = Math.floor(Math.min(...quads.map(q => q.length)) / 2);
  const A = [], B = [];
  quads.forEach((q, i) => {
    const k = Math.floor((i * half + 3) / 4);
    const a = [], b = [];
    for (let t = 0; t < half; t++) { a.push(q[(t + k) % half]); b.push(q[half + (t + k) % half]); }
    A.push(a); B.push(b);
  });
  const ncw = Math.floor(Math.floor((8 * half) / 7) / 4) * 4;
  const pos = new Int32Array(ncw * 14);            // [j][bit][row, col]
  const pa = [0, 0, 0, 0], pb = [0, 0, 0, 0];
  const put = (j, bit, rc) => { pos[(j * 7 + bit) * 2] = rc[0]; pos[(j * 7 + bit) * 2 + 1] = rc[1]; };
  for (let j = 0; j < ncw; j++) {
    for (const b of [0, 2, 4]) {
      const q = (j + b / 2) % 4;
      const [e, o] = j % 2 === 0 ? [b, b + 1] : [b + 1, b];
      put(j, e, A[q][pa[q]++]);
      put(j, o, B[q][pb[q]++]);
    }
    const q = (j + 3) % 4;
    if (pa[q] <= pb[q]) put(j, 6, A[q][pa[q]++]);
    else put(j, 6, B[q][pb[q]++]);
  }
  const L = { geometry: g, ncw, pos };
  layoutCache.set(key, L);
  return L;
}

const permCache = new Map();

/** Fisher-Yates shuffle driven by Borland C++'s rand(). Data nibble i goes to slot p[i]. */
export function permutation(n, seed = SEED) {
  const key = n + ":" + seed;
  if (permCache.has(key)) return permCache.get(key);
  const p = new Int32Array(n);
  for (let i = 0; i < n; i++) p[i] = i;
  let s = seed >>> 0;
  for (let i = n - 1; i > 0; i--) {
    s = (Math.imul(s, 22695477) + 1) >>> 0;
    const r = (s >>> 16) & 0x7fff;
    const j = r % (i + 1);
    const t = p[i]; p[i] = p[j]; p[j] = t;
  }
  permCache.set(key, p);
  return p;
}

export const HEADER = 2;      // length of the compressed data, big-endian
export const TRAILER = 2;     // CRC-16/CCITT of the original data, big-endian

/** CRC-16/CCITT-FALSE (polynomial 0x1021, start 0xFFFF). */
export function crc16(data) {
  let crc = 0xffff;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i] << 8;
    for (let k = 0; k < 8; k++) crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

export function capacity(nbx, nby) {
  return (layout(nbx, nby).ncw >> 1) - HEADER - TRAILER;
}

// ---------------------------------------------------------------- LZW (12 bit)

const END = 256, FIRST = 257, LIMIT = 4096;

function lzwWidth(m) {
  const n = Math.min(FIRST + m - 1, LIMIT);
  return Math.max(9, 32 - Math.clz32(n - 1));
}

export function lzwCompress(data) {
  const table = new Map();
  for (let i = 0; i < 256; i++) table.set(String.fromCharCode(i), i);
  let nxt = FIRST;
  const codes = [];
  let w = "";
  for (let i = 0; i < data.length; i++) {
    const c = String.fromCharCode(data[i]);
    const wc = w + c;
    if (table.has(wc)) { w = wc; continue; }
    codes.push(table.get(w));
    if (nxt < LIMIT) table.set(wc, nxt++);
    w = c;
  }
  if (w) codes.push(table.get(w));
  codes.push(END);
  const out = [];
  let acc = 0, nbits = 0;
  codes.forEach((code, i) => {
    const width = lzwWidth(i + 1);
    acc = (acc << width) | code;            // acc stays below 2^20
    nbits += width;
    while (nbits >= 8) { nbits -= 8; out.push((acc >> nbits) & 0xff); }
    acc &= (1 << nbits) - 1;
  });
  if (nbits) out.push((acc << (8 - nbits)) & 0xff);
  return Uint8Array.from(out);
}

/** Decompress. With strict=true, the END code must sit in the last byte of data. */
export function lzwDecompress(data, strict = false) {
  let pos = 0, m = 0;
  const read = () => {
    if (pos >= 8 * data.length) throw new DuoScriptError("LZW stream runs past its end – too much damage?");
    m++;
    let v = 0;
    const width = lzwWidth(m);
    for (let k = 0; k < width; k++) {
      const byte = (pos >> 3) < data.length ? data[pos >> 3] : 0;
      v = (v << 1) | ((byte >> (7 - (pos & 7))) & 1);
      pos++;
    }
    return v;
  };
  const table = [];
  for (let i = 0; i < 256; i++) table.push([i]);
  table.push([]);                                   // index 256 = END
  const out = [];
  const endCheck = () => {
    if (strict && ((pos + 7) >> 3) !== data.length) throw new DuoScriptError("LZW stream does not end where its length says");
  };
  let code = read();
  if (code === END) { endCheck(); return Uint8Array.from(out); }
  if (code >= 256) throw new DuoScriptError("bad LZW data");
  let prev = table[code];
  for (const b of prev) out.push(b);
  for (;;) {
    code = read();
    if (code === END) { endCheck(); break; }
    let entry;
    if (code < table.length && code !== END) entry = table[code];
    else if (code === table.length) entry = prev.concat(prev.slice(0, 1));
    else throw new DuoScriptError("bad LZW data – too much damage?");
    for (const b of entry) out.push(b);
    if (table.length < LIMIT) table.push(prev.concat(entry.slice(0, 1)));
    prev = entry;
    if (out.length > 1 << 22) throw new DuoScriptError("bad LZW data – too much damage?");
  }
  return Uint8Array.from(out);
}

// ---------------------------------------------------------------- encode (for tests)

export function payloadNibbles(data, ncw) {
  const comp = lzwCompress(data);
  if (comp.length > 0xffff) throw new DuoScriptError("data too long for the 2-byte length header");
  const crc = crc16(data);
  const raw = [comp.length >> 8, comp.length & 255, ...comp, crc >> 8, crc & 255];
  if (2 * raw.length > ncw) throw new DuoScriptError(`data needs ${raw.length} bytes, this code holds ${ncw >> 1}`);
  const nib = [];
  for (const b of raw) nib.push(b >> 4, b & 15);
  while (nib.length + 2 <= ncw) nib.push(2, 0);   // pad with spaces (char 32)
  while (nib.length < ncw) nib.push(0);
  return nib;
}

/** Return the page as cells (1 = black), row-major, with its width and height. */
export function encode(data, nbx, nby) {
  const L = layout(nbx, nby), g = L.geometry;
  const nib = payloadNibbles(data, L.ncw);
  const perm = permutation(L.ncw);
  const slot = new Uint8Array(L.ncw);
  for (let i = 0; i < L.ncw; i++) slot[perm[i]] = nib[i];
  const W = g.W, H = g.H, page = new Uint8Array(W * H);
  const set = (r, c, v) => { page[r * W + c] = v; };
  for (let j = 0; j < L.ncw; j++) {
    const cw = CODEWORDS[slot[j]];
    for (let b = 0; b < 7; b++) {
      const k = (j * 7 + b) * 2;
      set(g.toPageY(L.pos[k]), g.toPageX(L.pos[k + 1]), cw[b]);
    }
  }
  for (let by = 1; by < nby; by++) {
    const r = Y0 + 1 + by * (BH + G) - G;
    for (let x = 0; x < g.Wd; x++) { set(r, X0 + 1 + x, (x + 1) % 2); set(r + 1, X0 + 1 + x, 1); }
  }
  for (let bx = 1; bx < nbx; bx++) {
    const c = X0 + 1 + bx * (BW + G) - G;
    for (let y = 0; y < g.Hd; y++) { set(Y0 + 1 + y, c, (y + 1) % 2); set(Y0 + 1 + y, c + 1, 1); }
  }
  for (let i = 0; i <= g.Wd; i++) { set(Y0, X0 + i, 1); set(Y0 - 1, X0 + i, (i + 1) % 2); }
  for (let i = 0; i <= g.Hd; i++) { set(Y0 + i, X0, 1); set(Y0 + i, X0 - 1, (i + 1) % 2); }
  const R = Y0 + 1 + g.Hd, C = X0 + 1 + g.Wd;
  for (const [r0, c0] of [[Y0 - F, X0 - F], [Y0 - F, C], [R, X0 - F], [R, C]])
    for (let r = r0; r < r0 + F; r++) for (let c = c0; c < c0 + F; c++) set(r, c, 1);
  return { cells: page, W, H };
}

// ---------------------------------------------------------------- decode

// Attempts of the retry search; each must pass LZW, the padding check and CRC-16. A 16-bit
// checksum lets about one random candidate in 65,536 through, so a result found by searching
// carries a small risk of being wrong (about 1 in 1,000 pages at the damage limit in tests).
export const MAX_TRIES = 256;

/** Small binary heap of [priority, value]. */
class Heap {
  constructor() { this.a = []; }
  get size() { return this.a.length; }
  push(p, v) {
    const a = this.a; a.push([p, v]);
    let i = a.length - 1;
    while (i > 0) { const q = (i - 1) >> 1; if (a[q][0] <= a[i][0]) break; [a[q], a[i]] = [a[i], a[q]]; i = q; }
  }
  pop() {
    const a = this.a, top = a[0], last = a.pop();
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < a.length && a[l][0] < a[m][0]) m = l;
        if (r < a.length && a[r][0] < a[m][0]) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]]; i = m;
      }
    }
    return top;
  }
}

/**
 * Retry the least certain decisions, guided by the length header and the padding.
 * Every slot gets up to three alternative codewords that came close. The header is tried
 * first (it decides where the text ends); then the least certain codewords inside the text
 * are changed in order of how little each change costs, until LZW, padding and CRC agree.
 */
function search(slot, costs, perm, ncw, attempt, first) {
  const options = (j) => {
    const c = costs.subarray(j * 16, j * 16 + 16);
    const idx = Array.from({ length: 16 }, (_, i) => i).sort((a, b) => c[a] - c[b] || a - b);
    const best = c[idx[0]];
    const out = [[0, idx[0]]];
    for (const k of idx.slice(1, 4)) if (c[k] - best <= 1.25) out.push([c[k] - best, k]);
    return out;
  };
  function* walk(slots, base) {
    const opts = slots.map(options);
    const key = (idx) => idx.join(",");
    const start = slots.map(() => 0);
    const heap = new Heap(), seen = new Set([key(start)]);
    heap.push(0, start);
    while (heap.size) {
      const [pen, idx] = heap.pop();
      if (idx.some(v => v)) {
        const sl = base.slice();
        slots.forEach((j, i) => { sl[j] = opts[i][idx[i]][1]; });
        yield sl;
      }
      for (let i = 0; i < idx.length; i++) if (idx[i] + 1 < opts[i].length) {
        const nxt = idx.slice(); nxt[i]++;
        const k = key(nxt);
        if (!seen.has(k)) { seen.add(k); heap.push(pen - opts[i][idx[i]][0] + opts[i][idx[i] + 1][0], nxt); }
      }
    }
  }
  let tries = 0, nh = 0;
  const hs = Array.from(perm.subarray(0, 4));
  const headers = (function* () { yield slot; yield* walk(hs, slot); })();
  for (const hdr of headers) {
    if (++nh > 16) break;
    const nib = (i) => hdr[perm[i]];
    const clen = (nib(0) << 12) | (nib(1) << 8) | (nib(2) << 4) | nib(3);
    const used = 2 * (clen + 4);
    if (used > ncw) continue;
    const npad = (ncw - used) >> 1;
    if (npad >= 8) {
      let ok = 0;
      for (let k = 0; k < npad; k++) if (nib(used + 2 * k) === 2 && nib(used + 2 * k + 1) === 0) ok++;
      if (ok / npad < 0.9) continue;
    }
    const text = Array.from(perm.subarray(4, used));
    const marg = text.map(j => { const o = options(j); return o.length > 1 ? o[1][0] : 9; });
    const weak = text.map((j, i) => [marg[i], i, j]).sort((a, b) => a[0] - b[0] || a[1] - b[1])
      .slice(0, 14).filter(t => t[0] < 9).map(t => t[2]);
    const tryList = (function* () { if (hdr !== slot) yield hdr; yield* walk(weak, hdr); })();
    for (const sl of tryList) {
      if (++tries > MAX_TRIES) throw first;
      try { return { data: attempt(sl), tries }; } catch (e) { if (!(e instanceof DuoScriptError)) throw e; }
    }
  }
  throw first;
}

/**
 * Decode a page given as cells (0 white, 1 black, 2 erased), aligned to the page grid
 * (row-major, g.W x g.H). conf, if given, holds a confidence per cell (0..1).
 * Returns { data, nbx, nby, corrected, blockQuality }.
 */
export function decodeCells(cells, nbx, nby, conf = null) {
  const L = layout(nbx, nby), g = L.geometry, ncw = L.ncw;
  if (cells.length !== g.W * g.H) throw new DuoScriptError(`expected ${g.H}x${g.W} cells`);
  const bits = new Uint8Array(ncw * 7), erased = new Uint8Array(ncw * 7), cc = new Float64Array(ncw * 7);
  const blk = new Int32Array(ncw * 7);
  for (let i = 0; i < ncw * 7; i++) {
    const y = L.pos[2 * i], x = L.pos[2 * i + 1];
    const idx = g.toPageY(y) * g.W + g.toPageX(x);
    const v = cells[idx];
    erased[i] = v === 2 ? 1 : 0;
    bits[i] = v === 2 ? 0 : v;
    cc[i] = v === 2 ? 0 : (conf ? conf[idx] : 1);
    blk[i] = Math.floor(y / BH) * nbx + Math.floor(x / BW);
  }
  const slot = new Uint8Array(ncw), second = new Uint8Array(ncw);
  const dist = new Int32Array(ncw), margin = new Float64Array(ncw);
  const costs = new Float64Array(ncw * 16);
  for (let j = 0; j < ncw; j++) {
    const cost = costs.subarray(j * 16, j * 16 + 16);
    for (let n = 0; n < 16; n++) {
      const cw = CODEWORDS[n];
      let c = 0;
      for (let b = 0; b < 7; b++) {
        const i = j * 7 + b;
        if (cw[b] !== bits[i]) c += conf ? cc[i] : (erased[i] ? 0 : 1);
      }
      cost[n] = c;
    }
    // stable order: lowest index wins ties
    let b1 = 0;
    for (let n = 1; n < 16; n++) if (cost[n] < cost[b1]) b1 = n;
    let b2 = b1 === 0 ? 1 : 0;
    for (let n = 0; n < 16; n++) if (n !== b1 && cost[n] < cost[b2]) b2 = n;
    slot[j] = b1; second[j] = b2;
    margin[j] = cost[b2] - cost[b1];
    if (conf) {
      let diff = 0;
      for (let b = 0; b < 7; b++) if (CODEWORDS[b1][b] !== bits[j * 7 + b]) diff++;
      dist[j] = cost[b1] > 0 ? diff : 0;
    } else {
      dist[j] = cost[b2] === cost[b1] ? 99 : cost[b1];
    }
  }

  // quality map: per block, the share of codeword bits that agree with the decoded codeword
  const q = new Float64Array(nbx * nby), nq = new Float64Array(nbx * nby);
  for (let j = 0; j < ncw; j++) for (let b = 0; b < 7; b++) {
    const i = j * 7 + b;
    if (CODEWORDS[slot[j]][b] === bits[i] && !erased[i]) q[blk[i]]++;
    nq[blk[i]]++;
  }
  const blockQuality = Array.from(q, (v, i) => v / Math.max(nq[i], 1));

  const perm = permutation(ncw);
  const attempt = (sl) => {
    const nib = new Uint8Array(ncw);
    for (let i = 0; i < ncw; i++) nib[i] = sl[perm[i]];
    const amb = (i) => dist[perm[i]] === 99;
    const nbytes = ncw >> 1;
    const raw = new Uint8Array(nbytes);
    for (let i = 0; i < nbytes; i++) raw[i] = (nib[2 * i] << 4) | nib[2 * i + 1];
    const clen = (raw[0] << 8) | raw[1];
    if (clen + 4 > nbytes || amb(0) || amb(1) || amb(2) || amb(3)) throw new DuoScriptError("bad length header – too much damage?");
    const used = 2 * (clen + 4);
    if (!conf) {
      let n = 0;
      for (let i = 0; i < used; i++) if (amb(i)) n++;
      if (n) throw new DuoScriptError(`${n} codewords could not be resolved – too much damage`);
    }
    const npad = (ncw - used) >> 1;
    if (npad >= 8) {
      let ok = 0;
      for (let k = 0; k < npad; k++) if (nib[used + 2 * k] === 2 && nib[used + 2 * k + 1] === 0) ok++;
      if (ok / npad < 0.9) throw new DuoScriptError("padding is not intact – wrong grid or too much damage");
    }
    const out = lzwDecompress(raw.subarray(2, 2 + clen), true);
    if (crc16(out) !== ((raw[2 + clen] << 8) | raw[3 + clen])) throw new DuoScriptError("checksum mismatch");
    return out;
  };

  let data, searched = 0;
  try {
    data = attempt(slot);
  } catch (first) {
    if (!conf || !(first instanceof DuoScriptError)) throw first;
    ({ data, tries: searched } = search(slot, costs, perm, ncw, attempt, first));
  }
  let corrected = 0;
  for (let j = 0; j < ncw; j++) if (dist[j] > 0 && dist[j] !== 99) corrected++;
  return { data, nbx, nby, corrected, blockQuality, searched };
}

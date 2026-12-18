// Small image operations on gray float images: { w, h, data: Float32Array }.
// They stand in for the OpenCV and SciPy calls of src/duoscript/scan.py.

export const img = (w, h, data = new Float32Array(w * h)) => ({ w, h, data });

/** Area resampling (like cv2.INTER_AREA when shrinking). */
export function resizeArea(src, nw, nh) {
  const tmp = img(nw, src.h);
  const sx = src.w / nw;
  for (let x = 0; x < nw; x++) {
    const a = x * sx, b = (x + 1) * sx;
    const i0 = Math.floor(a), i1 = Math.min(Math.ceil(b), src.w);
    for (let y = 0; y < src.h; y++) {
      let s = 0;
      const row = y * src.w;
      for (let i = i0; i < i1; i++) {
        const wgt = Math.min(b, i + 1) - Math.max(a, i);
        s += wgt * src.data[row + i];
      }
      tmp.data[y * nw + x] = s / sx;
    }
  }
  const out = img(nw, nh);
  const sy = src.h / nh;
  for (let y = 0; y < nh; y++) {
    const a = y * sy, b = (y + 1) * sy;
    const j0 = Math.floor(a), j1 = Math.min(Math.ceil(b), src.h);
    for (let x = 0; x < nw; x++) {
      let s = 0;
      for (let j = j0; j < j1; j++) s += (Math.min(b, j + 1) - Math.max(a, j)) * tmp.data[j * nw + x];
      out.data[y * nw + x] = s / sy;
    }
  }
  return out;
}

/** Bilinear resize with pixel-center alignment (like cv2.INTER_LINEAR). */
export function resizeLinear(src, nw, nh) {
  const out = img(nw, nh);
  const sx = src.w / nw, sy = src.h / nh;
  const x0 = new Int32Array(nw), x1 = new Int32Array(nw), fx = new Float32Array(nw);
  for (let x = 0; x < nw; x++) {
    let f = (x + 0.5) * sx - 0.5;
    if (f < 0) f = 0;
    let i = Math.floor(f);
    if (i >= src.w - 1) { i = src.w - 1; f = i; }
    x0[x] = i; x1[x] = Math.min(i + 1, src.w - 1); fx[x] = f - i;
  }
  for (let y = 0; y < nh; y++) {
    let f = (y + 0.5) * sy - 0.5;
    if (f < 0) f = 0;
    let j = Math.floor(f);
    if (j >= src.h - 1) { j = src.h - 1; f = j; }
    const j1 = Math.min(j + 1, src.h - 1), fy = f - j;
    const r0 = j * src.w, r1 = j1 * src.w, o = y * nw;
    for (let x = 0; x < nw; x++) {
      const a = src.data[r0 + x0[x]] * (1 - fx[x]) + src.data[r0 + x1[x]] * fx[x];
      const b = src.data[r1 + x0[x]] * (1 - fx[x]) + src.data[r1 + x1[x]] * fx[x];
      out.data[o + x] = a * (1 - fy) + b * fy;
    }
  }
  return out;
}

/** Running maximum over [i - rad, i + rad] of a strided line (outside ignored). */
function lineMax(src, off, stride, n, rad, dst, buf) {
  if (rad <= 0) { for (let i = 0; i < n; i++) dst[off + i * stride] = src[off + i * stride]; return; }
  // van Herk / Gil-Werman with block size 2*rad+1
  const k = 2 * rad + 1, m = n + 2 * rad;
  const g = buf.g, h = buf.h;
  const at = (t) => { const i = t - rad; return i >= 0 && i < n ? src[off + i * stride] : -Infinity; };
  for (let t = 0; t < m; t++) g[t] = (t % k === 0) ? at(t) : Math.max(g[t - 1], at(t));
  for (let t = m - 1; t >= 0; t--) h[t] = (t % k === k - 1 || t === m - 1) ? at(t) : Math.max(h[t + 1], at(t));
  for (let i = 0; i < n; i++) {
    // window in padded coordinates: [i, i + 2 rad]
    dst[off + i * stride] = Math.max(h[i], g[i + 2 * rad]);
  }
}

function maxBuf(n) { return { g: new Float32Array(n), h: new Float32Array(n) }; }

/** Grayscale dilation with OpenCV's elliptical structuring element of size k x k. */
export function dilateEllipse(src, k) {
  const r = Math.floor(k / 2), c = r;
  const { w, h } = src;
  const out = img(w, h);
  out.data.fill(-Infinity);
  const hm = new Float32Array(w * h);
  const buf = maxBuf(w + 2 * k + 2);
  let lastDx = -1;
  for (let dy = 0; dy <= r; dy++) {
    const dx = r ? Math.round(c * Math.sqrt((r * r - dy * dy) / (r * r))) : 0;
    if (dx !== lastDx) {
      for (let y = 0; y < h; y++) lineMax(src.data, y * w, 1, w, dx, hm, buf);
      lastDx = dx;
    }
    for (const s of dy ? [dy, -dy] : [0]) {
      for (let y = 0; y < h; y++) {
        const ys = y + s;
        if (ys < 0 || ys >= h) continue;
        const o = y * w, os = ys * w;
        for (let x = 0; x < w; x++) if (hm[os + x] > out.data[o + x]) out.data[o + x] = hm[os + x];
      }
    }
  }
  return out;
}

/** Square maximum filter of size (2 rad + 1), edges reflected (like scipy maximum_filter). */
export function maxFilter(src, rad) {
  const { w, h } = src;
  const tmp = new Float32Array(w * h), out = img(w, h);
  const line = new Float32Array(Math.max(w, h) + 2 * rad);
  const run = (get, n, set) => {
    for (let i = 0; i < n + 2 * rad; i++) {
      let j = i - rad;
      if (j < 0) j = -j - 1; else if (j >= n) j = 2 * n - j - 1;
      line[i] = get(Math.min(Math.max(j, 0), n - 1));
    }
    // simple deque-free sliding max (rad is small)
    for (let i = 0; i < n; i++) {
      let m = -Infinity;
      for (let t = i; t <= i + 2 * rad; t++) if (line[t] > m) m = line[t];
      set(i, m);
    }
  };
  for (let y = 0; y < h; y++) run(x => src.data[y * w + x], w, (x, v) => { tmp[y * w + x] = v; });
  for (let x = 0; x < w; x++) run(y => tmp[y * w + x], h, (y, v) => { out.data[y * w + x] = v; });
  return out;
}

function reflect101(i, n) {
  if (n === 1) return 0;
  while (i < 0 || i >= n) { if (i < 0) i = -i; if (i >= n) i = 2 * n - 2 - i; }
  return i;
}

function convolve1d(src, w, h, kernel, horizontal) {
  const out = new Float32Array(w * h);
  const r = (kernel.length - 1) >> 1;
  const n = horizontal ? w : h, lines = horizontal ? h : w;
  const line = new Float32Array(n + 2 * r);
  for (let l = 0; l < lines; l++) {
    for (let i = -r; i < n + r; i++) {
      const j = reflect101(i, n);
      line[i + r] = horizontal ? src[l * w + j] : src[j * w + l];
    }
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let t = 0; t < kernel.length; t++) s += kernel[t] * line[i + t];
      if (horizontal) out[l * w + i] = s; else out[i * w + l] = s;
    }
  }
  return out;
}

function boxBlur1d(src, w, h, rad, horizontal) {
  const out = new Float32Array(w * h);
  const n = horizontal ? w : h, lines = horizontal ? h : w;
  const k = 2 * rad + 1;
  const get = horizontal ? (l, i) => src[l * w + reflect101(i, n)] : (l, i) => src[reflect101(i, n) * w + l];
  for (let l = 0; l < lines; l++) {
    let s = 0;
    for (let i = -rad; i <= rad; i++) s += get(l, i);
    for (let i = 0; i < n; i++) {
      if (horizontal) out[l * w + i] = s / k; else out[i * w + l] = s / k;
      s += get(l, i + rad + 1) - get(l, i - rad);
    }
  }
  return out;
}

/** Gaussian blur with OpenCV's kernel size for float images; very wide blurs use three boxes. */
export function gaussianBlur(src, sigma) {
  const { w, h } = src;
  const ksize = Math.round(sigma * 4 * 2 + 1) | 1;
  if (ksize <= 151) {
    const r = (ksize - 1) / 2, kern = new Float32Array(ksize);
    let s = 0;
    for (let i = 0; i < ksize; i++) { kern[i] = Math.exp(-((i - r) ** 2) / (2 * sigma * sigma)); s += kern[i]; }
    for (let i = 0; i < ksize; i++) kern[i] /= s;
    const a = convolve1d(src.data, w, h, kern, true);
    return img(w, h, convolve1d(a, w, h, kern, false));
  }
  // three box blurs approximate a Gaussian of the same sigma
  const rad = Math.max(1, Math.round((Math.sqrt(4 * sigma * sigma + 1) - 1) / 2));
  let d = src.data;
  for (let p = 0; p < 3; p++) d = boxBlur1d(d, w, h, rad, true);
  for (let p = 0; p < 3; p++) d = boxBlur1d(d, w, h, rad, false);
  return img(w, h, d);
}

export function copyMakeBorderReplicate(src, pad) {
  const w = src.w + 2 * pad, h = src.h + 2 * pad, out = img(w, h);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(Math.max(y - pad, 0), src.h - 1);
    for (let x = 0; x < w; x++) {
      const sx = Math.min(Math.max(x - pad, 0), src.w - 1);
      out.data[y * w + x] = src.data[sy * src.w + sx];
    }
  }
  return out;
}

/** Otsu threshold on 8-bit values; returns the threshold t (ink = value <= t). */
export function otsu(u8) {
  const hist = new Float64Array(256);
  for (let i = 0; i < u8.length; i++) hist[u8[i]]++;
  const N = u8.length;
  let mu = 0;
  for (let i = 0; i < 256; i++) mu += i * hist[i] / N;
  // same recurrence as OpenCV's getThreshVal_Otsu_8u
  const EPS = 1.1920929e-7;
  let q1 = 0, mu1 = 0, best = 0, maxS = 0;
  for (let i = 0; i < 256; i++) {
    const p = hist[i] / N;
    mu1 *= q1;
    q1 += p;
    const q2 = 1 - q1;
    if (Math.min(q1, q2) < EPS || Math.max(q1, q2) > 1 - EPS) continue;
    mu1 = (mu1 + i * p) / q1;
    const mu2 = (mu - q1 * mu1) / q2;
    const s = q1 * q2 * (mu1 - mu2) ** 2;
    if (s > maxS) { maxS = s; best = i; }
  }
  return best;
}

/** Exact Euclidean distance from every nonzero pixel to the nearest zero pixel. */
export function distanceTransform(mask, w, h) {
  const INF = 1e20;
  const f = new Float64Array(Math.max(w, h)), d = new Float64Array(Math.max(w, h));
  const v = new Int32Array(Math.max(w, h)), z = new Float64Array(Math.max(w, h) + 1);
  const tmp = new Float64Array(w * h);
  const dt1 = (n) => {
    let k = 0; v[0] = 0; z[0] = -INF; z[1] = INF;
    for (let q = 1; q < n; q++) {
      let s;
      for (;;) {
        s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
        if (s <= z[k]) { k--; if (k < 0) { k = 0; break; } } else break;
      }
      k++; v[k] = q; z[k] = s; z[k + 1] = INF;
    }
    k = 0;
    for (let q = 0; q < n; q++) {
      while (z[k + 1] < q) k++;
      d[q] = (q - v[k]) ** 2 + f[v[k]];
    }
  };
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) f[y] = mask[y * w + x] ? INF : 0;
    dt1(h);
    for (let y = 0; y < h; y++) tmp[y * w + x] = d[y];
  }
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) f[x] = tmp[y * w + x];
    dt1(w);
    for (let x = 0; x < w; x++) out[y * w + x] = Math.sqrt(Math.min(d[x], INF));
  }
  return out;
}

/** Bilinear sample at (x, y); NaN when any of the four neighbors is outside. */
export function sampleAt(im, x, y) {
  const x0 = Math.floor(x), y0 = Math.floor(y);
  if (!(x0 >= 0 && y0 >= 0 && x0 + 1 < im.w && y0 + 1 < im.h)) {
    // exactly on the last row/column: allow it
    if (x0 >= 0 && y0 >= 0 && x0 < im.w && y0 < im.h && x === x0 && y === y0) return im.data[y0 * im.w + x0];
    return NaN;
  }
  const fx = x - x0, fy = y - y0, o = y0 * im.w + x0, d = im.data;
  return (d[o] * (1 - fx) + d[o + 1] * fx) * (1 - fy) + (d[o + im.w] * (1 - fx) + d[o + im.w + 1] * fx) * fy;
}

// ---------------------------------------------------------------- small linear algebra

/** Homography mapping four src points to four dst points (like cv2.getPerspectiveTransform). */
export function perspective(src, dst) {
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i], [u, v] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -x * u, -y * u]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -x * v, -y * v]); b.push(v);
  }
  const s = solve(A, b);
  return [s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7], 1];
}

export function solve(A, b) {
  const n = b.length, M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    const d = M[c][c];
    if (Math.abs(d) < 1e-15) return new Array(n).fill(NaN);
    for (let r = 0; r < n; r++) if (r !== c) {
      const f = M[r][c] / d;
      if (f) for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((r, i) => r[n] / r[i]);
}

export function project(H, x, y) {
  const w = H[6] * x + H[7] * y + H[8];
  return [(H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w];
}

/** Principal direction of 2-D points (first right singular vector of the centered points). */
export function principal(pts) {
  let mx = 0, my = 0;
  for (const [x, y] of pts) { mx += x; my += y; }
  mx /= pts.length; my /= pts.length;
  let sxx = 0, sxy = 0, syy = 0;
  for (const [x, y] of pts) { const a = x - mx, b = y - my; sxx += a * a; sxy += a * b; syy += b * b; }
  const t = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  return { c: [mx, my], d: [Math.cos(t), Math.sin(t)] };
}

// ---------------------------------------------------------------- numpy-like helpers

export function interp(x, xp, fp) {
  // like np.interp: xp increasing; outside -> end values
  const n = xp.length;
  if (x <= xp[0]) return fp[0];
  if (x >= xp[n - 1]) return fp[n - 1];
  let lo = 0, hi = n - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (xp[m] <= x) lo = m; else hi = m; }
  const dx = xp[hi] - xp[lo];
  return dx ? fp[lo] + (fp[hi] - fp[lo]) * (x - xp[lo]) / dx : fp[hi];
}

export function median(arr) {
  const a = Array.from(arr).filter(v => !Number.isNaN(v)).sort((p, q) => p - q);
  if (!a.length) return NaN;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : 0.5 * (a[m - 1] + a[m]);
}

export function percentile(sorted, p) {
  const pos = (sorted.length - 1) * p / 100, i = Math.floor(pos), f = pos - i;
  return i + 1 < sorted.length ? sorted[i] * (1 - f) + sorted[i + 1] * f : sorted[i];
}

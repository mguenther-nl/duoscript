// Read a DuoScript page from a scan or a photo. A JavaScript port of
// src/duoscript/scan.py; see that file for the reasoning behind every step.
//
// 1. Normalize lighting and find the corner squares (distance-transform peaks
//    that are solid inside and light around, except toward the code).
// 2. Try the four orientations and nearby block counts; keep the candidate whose
//    solid lines are darkest.
// 3. Refine: follow every solid line, then every dot ruler, to build a smooth
//    correction field (uneven hand scans, curled pages).
// 4. Sample every cell, mark flat areas (holes, stains, missing pieces) as erased,
//    and decode with soft Hamming decoding.

import { BH, BW, F, G, X0, Y0, Geometry, DuoScriptError, decodeCells, layout } from "./core.js";
import {
  img, resizeArea, resizeLinear, dilateEllipse, maxFilter, gaussianBlur, copyMakeBorderReplicate,
  otsu, distanceTransform, sampleAt, perspective, project, principal, interp, median, percentile, solve,
} from "./imgops.js";
import Delaunator from "./vendor/delaunator.js";

const MAX_BLOCKS = 32;
const DETECT_SIDE = 1600;    // corner squares are looked for at this size at most

// ------------------------------------------------------------------ helpers

function normalize(gray, frac) {
  const small = resizeArea(gray, Math.round(gray.w * 0.25), Math.round(gray.h * 0.25));
  const k = Math.max(5, Math.floor(Math.min(small.w, small.h) / frac) | 1);
  let paper = dilateEllipse(small, k);
  paper = gaussianBlur(paper, k / 2);
  paper = resizeLinear(paper, gray.w, gray.h);
  const out = img(gray.w, gray.h);
  for (let i = 0; i < out.data.length; i++) {
    const v = gray.data[i] / Math.max(paper.data[i], 1e-3);
    out.data[i] = v < 0 ? 0 : v > 1.2 ? 1.2 : v;
  }
  return out;
}

const blurCache = new WeakMap();
function blurred(norm, sigma) {
  let m = blurCache.get(norm);
  if (!m) { m = new Map(); blurCache.set(norm, m); }
  const key = sigma.toFixed(4);
  if (!m.has(key)) m.set(key, gaussianBlur(norm, sigma));
  return m.get(key);
}

const nanmean = (arr) => {
  let s = 0, n = 0;
  for (const v of arr) if (!Number.isNaN(v)) { s += v; n++; }
  return n ? s / n : NaN;
};

// ------------------------------------------------------------------ corners

function singleDarkArc(dark, maxLen) {
  if (!dark.some(Boolean)) return true;
  if (dark.every(Boolean)) return false;
  const k = dark.indexOf(false);
  const d = dark.slice(k).concat(dark.slice(0, k));
  let runs = [], cur = 0;
  for (const v of d) { if (v) cur++; else if (cur) { runs.push(cur); cur = 0; } }
  if (cur) runs.push(cur);
  runs = runs.filter(r => r > 1);
  return runs.length <= 1 && (!runs.length || runs[0] <= maxLen);
}

/** Morphological closing of a 0/1 mask with an elliptical k x k element (outside ignored). */
function closeMask(mask, w, h, k) {
  const f = img(w, h, Float32Array.from(mask));
  const d = dilateEllipse(f, k);
  for (let i = 0; i < d.data.length; i++) d.data[i] = 1 - d.data[i];
  const e = dilateEllipse(d, k);
  const out = new Uint8Array(w * h);
  for (let i = 0; i < out.length; i++) out[i] = e.data[i] < 0.5 ? 1 : 0;
  return out;
}

function findCornerSquares(ink, w, h, margin = 0) {
  // printed squares often look speckled in a photo (toner texture, glare): close small holes
  // before measuring how solid a blob is; the ring test below still uses the raw mask
  const k = Math.max(3, Math.round(Math.min(h, w) / 400) | 1);
  const solid = closeMask(ink, w, h, k);
  // and fill what's left by majority: a pixel inside a mostly dark 5 x 5 area counts as dark
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (solid[y * w + x]) continue;
    let n = 0;
    for (let dy = -2; dy <= 2; dy++) {
      const yy = Math.min(h - 1, Math.max(0, y + dy < 0 ? -(y + dy) - 1 : y + dy >= h ? 2 * h - (y + dy) - 1 : y + dy));
      for (let dx = -2; dx <= 2; dx++) {
        const xr = x + dx, xx = xr < 0 ? -xr - 1 : xr >= w ? 2 * w - xr - 1 : xr;
        n += ink[yy * w + Math.min(w - 1, Math.max(0, xx))];
      }
    }
    if (n > 12.5) solid[y * w + x] = 1;
  }
  const dist = distanceTransform(solid, w, h);
  const mx = maxFilter(img(w, h, dist), 4).data;
  const peaks = [];
  for (let i = 0; i < dist.length; i++) if (dist[i] >= 3 && dist[i] === mx[i]) peaks.push(i);
  peaks.sort((a, b) => dist[b] - dist[a] || a - b);
  peaks.length = Math.min(peaks.length, 5000);
  const ang = Array.from({ length: 48 }, (_, i) => 2 * Math.PI * i / 48);
  const cosA = ang.map(Math.cos), sinA = ang.map(Math.sin);
  const cands = [], taken = [];
  const sw = (w >> 3) + 1, seen = new Uint8Array(((h >> 3) + 1) * sw);
  for (const p of peaks) {
    const y = Math.floor(p / w), x = p % w, r = dist[p];
    if (seen[(y >> 3) * sw + (x >> 3)] || cands.length >= 12) continue;
    if (!(y >= margin && y < h - margin && x >= margin && x < w - margin)) continue;   // in the padding
    const rr = Math.floor(Math.max(1, Math.floor(r / 8)));
    for (let yy = Math.max(0, (y >> 3) - rr); yy <= Math.min((h >> 3), (y >> 3) + rr); yy++)
      for (let xx = Math.max(0, (x >> 3) - rr); xx <= Math.min((w >> 3), (x >> 3) + rr); xx++) seen[yy * sw + xx] = 1;
    if (taken.some(([tx, ty, tr]) => (x - tx) ** 2 + (y - ty) ** 2 < (1.5 * tr) ** 2)) continue;
    const at = (rad, a, m = ink) => {
      const yy = Math.trunc(y + rad * sinA[a]), xx = Math.trunc(x + rad * cosA[a]);
      return yy >= 0 && yy < h && xx >= 0 && xx < w ? m[yy * w + xx] : 0;
    };
    let fill = 0;
    for (const rad of [0.5 * r, 0.9 * r]) for (let a = 0; a < 48; a++) fill += at(rad, a, solid);
    fill /= 96;
    const ring = [];
    for (let a = 0; a < 48; a++) ring.push((at(1.6 * r, a) + at(1.9 * r, a) + at(2.2 * r, a)) / 3 > 0.5);
    if (fill > 0.92 && singleDarkArc(ring, Math.floor(48 * 135 / 360))) {
      cands.push([r, x, y]);
      taken.push([x, y, r]);
    }
  }
  if (!cands.length) {
    const top = peaks.length ? dist[peaks[0]] : 0;
    throw new DuoScriptError(`no corner squares found (image ${w}×${h}, ${peaks.length} dark spots, largest ${top.toFixed(1)} px, ink ${(100 * ink.reduce((a, b) => a + b, 0) / ink.length).toFixed(0)}%)`);
  }
  // Small specks never form the group if there are clearly bigger blobs: the squares are
  // the largest solid things on the page apart from a dark background.
  const sizes = cands.map(c => c[0]).sort((a, b) => b - a);
  const floor = sizes.length > 1 ? 0.5 * sizes[1] : 0;
  let best = [], bestRef = 0;
  for (const [ref] of cands) {
    const group = cands.filter(c => 0.75 * ref <= c[0] && c[0] <= 1.33 * ref);
    if (group.length >= 3 && ref > bestRef && ref >= floor) {
      best = group.slice().sort((a, b) => Math.abs(a[0] - ref) - Math.abs(b[0] - ref)).slice(0, 4);
      bestRef = ref;
    }
  }
  if (!best.length) {
    const s = cands.slice().sort((a, b) => b[0] - a[0]);
    best = s.filter(c => c[0] > 0.55 * s[0][0]).slice(0, 4);
  }
  const centers = best.map(([r, x, y]) => {
    let sx = 0, sy = 0, sw2 = 0;
    for (let yy = Math.max(0, Math.trunc(y - r)); yy < Math.min(h, Math.trunc(y + r) + 1); yy++)
      for (let xx = Math.max(0, Math.trunc(x - r)); xx < Math.min(w, Math.trunc(x + r) + 1); xx++) {
        const wg = Math.max(0, dist[yy * w + xx] - 0.6 * r);
        sx += xx * wg; sy += yy * wg; sw2 += wg;
      }
    return [sx / sw2, sy / sw2];
  });
  const cell = 2 * median(best.map(c => c[0])) / F;
  return { centers, cell };
}

function orderQuad(pts) {
  let added = false;
  pts = pts.map(p => p.slice());
  if (pts.length === 3) {
    added = true;
    let bestAng = -1, idx = 0;
    for (let i = 0; i < 3; i++) {
      const p = pts[i], a = pts[(i + 1) % 3], b = pts[(i + 2) % 3];
      const ax = a[0] - p[0], ay = a[1] - p[1], bx = b[0] - p[0], by = b[1] - p[1];
      const c = (ax * bx + ay * by) / (Math.hypot(ax, ay) * Math.hypot(bx, by));
      const an = Math.acos(Math.max(-1, Math.min(1, c)));
      if (an > bestAng) { bestAng = an; idx = i; }
    }
    const b = pts[idx], p1 = pts[(idx + 1) % 3], p2 = pts[(idx + 2) % 3];
    pts.push([p1[0] + p2[0] - b[0], p1[1] + p2[1] - b[1]]);
  }
  if (pts.length !== 4) throw new DuoScriptError(`found ${pts.length} corner squares, need at least 3`);
  const cx = pts.reduce((s, p) => s + p[0], 0) / 4, cy = pts.reduce((s, p) => s + p[1], 0) / 4;
  const order = [0, 1, 2, 3].sort((i, j) => Math.atan2(pts[i][1] - cy, pts[i][0] - cx) - Math.atan2(pts[j][1] - cy, pts[j][0] - cx));
  return { quad: order.map(i => pts[i]), missing: added ? order.indexOf(3) : -1 };
}

function solidLineCells(g) {
  const xs = [], ys = [];
  for (let c = X0; c < X0 + g.Wd + 1; c++) { xs.push(c + 0.5); ys.push(Y0 + 0.5); }
  for (let r = Y0; r < Y0 + g.Hd + 1; r++) { xs.push(X0 + 0.5); ys.push(r + 0.5); }
  for (let by = 1; by < g.nby; by++) {
    const r = Y0 + 1 + by * (BH + G) - 1;
    for (let c = X0 + 1; c < X0 + 1 + g.Wd; c += 3) { xs.push(c + 0.5); ys.push(r + 0.5); }
  }
  for (let bx = 1; bx < g.nbx; bx++) {
    const c = X0 + 1 + bx * (BW + G) - 1;
    for (let r = Y0 + 1; r < Y0 + 1 + g.Hd; r += 3) { xs.push(c + 0.5); ys.push(r + 0.5); }
  }
  return [xs, ys];
}

const dist2 = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

function candidates(norm, quad, cell, missing) {
  const out = [];
  const blur = missing >= 0 ? blurred(norm, Math.max(0.5, cell / 3)) : null;
  for (let k = 0; k < 4; k++) {
    const corners = [0, 1, 2, 3].map(i => quad[(i + k) % 4]);
    const miss = missing >= 0 ? ((missing - k) % 4 + 4) % 4 : -1;
    const wpx = (dist2(corners[1], corners[0]) + dist2(corners[2], corners[3])) / 2;
    const hpx = (dist2(corners[3], corners[0]) + dist2(corners[2], corners[1])) / 2;
    const nbx0 = Math.round((wpx / cell - (X0 + 1) + G) / (BW + G));
    const nby0 = Math.round((hpx / cell - (Y0 + 1) + G) / (BH + G));
    for (let nbx = nbx0 - 2; nbx <= nbx0 + 2; nbx++) {
      for (let nby = nby0 - 2; nby <= nby0 + 2; nby++) {
        if (!(nbx >= 1 && nbx <= MAX_BLOCKS && nby >= 1 && nby <= MAX_BLOCKS)) continue;
        const g = new Geometry(nbx, nby);
        let H = perspective(g.cornerCenters(), corners);
        let cor = corners;
        if (miss >= 0) {
          const pts = completeCorner(blur, g, corners, miss, cell);
          if (pts) H = perspective(pts[0], pts[1]);
          cor = corners.slice();
          cor[miss] = project(H, ...g.cornerCenters()[miss]);
        }
        const [xs, ys] = solidLineCells(g);
        let dark = 0, finite = 0;
        for (let i = 0; i < xs.length; i++) {
          const [ix, iy] = project(H, xs[i], ys[i]);
          const v = sampleAt(norm, ix, iy);
          if (!Number.isNaN(v)) { finite++; if (v < 0.5) dark++; }
        }
        const score = finite ? dark / xs.length : 0;
        out.push({ score, nbx, nby, corners: cor, H, miss });
      }
    }
  }
  out.sort((a, b) => b.score - a.score);
  if (missing >= 0) {
    // the guessed fourth corner can be far off (perspective, damage over the lines it was
    // tracked along): for the best candidates, search for the corner position at which all
    // solid lines of the code are darkest
    const top = out.slice(0, 6).map(c => refineMissing(norm, c, cell)).sort((a, b) => b.score - a.score);
    return top.concat(out.slice(6));
  }
  return out;
}

/**
 * How much darker the solid lines are than the cells two cells beside them. Unlike plain
 * darkness this doesn't reward lines that run through a dark area (a torn-off corner over a
 * dark desk): there, line and surroundings are equally dark.
 */
function lineContrast(norm, g, H) {
  const pts = [];
  for (let c = X0; c < X0 + g.Wd + 1; c++) pts.push([c + 0.5, Y0 + 0.5, true]);
  for (let r = Y0; r < Y0 + g.Hd + 1; r++) pts.push([X0 + 0.5, r + 0.5, false]);
  for (let by = 1; by < g.nby; by++) {
    const r = Y0 + 1 + by * (BH + G) - 1;
    for (let c = X0 + 1; c < X0 + 1 + g.Wd; c += 3) pts.push([c + 0.5, r + 0.5, true]);
  }
  for (let bx = 1; bx < g.nbx; bx++) {
    const c = X0 + 1 + bx * (BW + G) - 1;
    for (let r = Y0 + 1; r < Y0 + 1 + g.Hd; r += 3) pts.push([c + 0.5, r + 0.5, false]);
  }
  const darkAt = (x, y) => {           // outside counts as paper
    const [ix, iy] = project(H, x, y), v = sampleAt(norm, ix, iy);
    return Number.isNaN(v) ? 0 : 1 - Math.min(1, Math.max(0, v));
  };
  let on = 0, side = 0;
  for (const [x, y, hz] of pts) {
    on += darkAt(x, y);
    side += hz ? darkAt(x, y - 2) + darkAt(x, y + 2) : darkAt(x - 2, y) + darkAt(x + 2, y);
  }
  return on / pts.length - side / (2 * pts.length);
}

function refineMissing(norm, cand, cell) {
  if (cand.miss < 0) return cand;
  const g = new Geometry(cand.nbx, cand.nby), cc = g.cornerCenters();
  const corners = cand.corners.map(p => p.slice());
  const scoreAt = (p) => {
    const c = corners.slice(); c[cand.miss] = p;
    return lineContrast(norm, g, perspective(cc, c));
  };
  let bp = corners[cand.miss].slice();
  const start = scoreAt(bp);
  let best = start;
  const size = Math.max(dist2(corners[1], corners[0]), dist2(corners[3], corners[0]));
  // coarse to fine: a steep photo can put the guess a third of the code away from the truth
  let radius = 0.35 * size, step = Math.max(2.0 * cell, 0.35 * size / 20);
  for (;;) {
    const c0 = bp.slice(), n = Math.min(Math.floor(radius / step), 20);   // bounded effort
    for (let dy = -n; dy <= n; dy++) for (let dx = -n; dx <= n; dx++) {
      const p = [c0[0] + dx * step, c0[1] + dy * step];
      const sc = scoreAt(p);
      if (sc > best + 1e-9) { best = sc; bp = p; }
    }
    if (step <= 0.1 * cell) break;
    radius = 1.5 * step; step = Math.max(0.1 * cell, step / 4);
  }
  if (best < start + 0.05) return cand;       // keep a corner that was tracked well; only fix clear misses
  corners[cand.miss] = bp;
  const H = perspective(cc, corners);
  const [xs, ys] = solidLineCells(g);
  let dark = 0, finite = 0;
  for (let i = 0; i < xs.length; i++) {
    const [ix, iy] = project(H, xs[i], ys[i]);
    const v = sampleAt(norm, ix, iy);
    if (!Number.isNaN(v)) { finite++; if (v < 0.5) dark++; }
  }
  return { score: finite ? dark / xs.length : 0, nbx: cand.nbx, nby: cand.nby, corners, H, miss: cand.miss };
}

// ------------------------------------------------------------------ missing corner

function trackLine(blur, start, end, cell) {
  const len = dist2(end, start);
  let u = [(end[0] - start[0]) / len, (end[1] - start[1]) / len];
  let n = [-u[1], u[0]];
  const step = 3 * cell;
  const offs = Array.from({ length: 51 }, (_, i) => -2.5 * cell + 5 * cell * i / 50);
  const along = Array.from({ length: 7 }, (_, i) => -1.5 * cell + 3 * cell * i / 6);
  let p = start.slice();
  const found = [];
  let misses = 0, walked = 0;
  while (walked < len && misses < 6) {
    let q = [p[0] + step * u[0], p[1] + step * u[1]];
    const dark = offs.map(o => {
      let s = 0, c = 0;
      for (const a of along) {
        const v = sampleAt(blur, q[0] + o * n[0] + a * u[0], q[1] + o * n[1] + a * u[1]);
        if (!Number.isNaN(v)) { s += 1 - v; c++; }
      }
      return c ? s / c : NaN;
    });
    const fin = dark.filter(v => !Number.isNaN(v));
    if (fin.length && Math.max(...fin) - median(fin) > 0.25) {
      let j = 0;
      for (let i = 0; i < dark.length; i++) if (!Number.isNaN(dark[i]) && (Number.isNaN(dark[j]) || dark[i] > dark[j])) j = i;
      q = [q[0] + offs[j] * n[0], q[1] + offs[j] * n[1]];
      found.push(q.slice());
      misses = 0;
      if (found.length >= 4) {
        const { d } = principal(found.slice(-12));
        u = d[0] * u[0] + d[1] * u[1] > 0 ? d : [-d[0], -d[1]];
        n = [-u[1], u[0]];
      }
    } else misses++;
    p = q;
    walked += step;
  }
  return found.length >= 5 ? found : null;
}

function intersect(a, b) {
  const { c: c1, d: d1 } = principal(a), { c: c2, d: d2 } = principal(b);
  const det = d1[0] * -d2[1] - -d2[0] * d1[1];
  if (Math.abs(det) < 1e-6) return null;
  const t = solve([[d1[0], -d2[0]], [d1[1], -d2[1]]], [c2[0] - c1[0], c2[1] - c1[1]]);
  return [c1[0] + t[0] * d1[0], c1[1] + t[0] * d1[1]];
}

function completeCorner(blur, g, corners, missing, cell) {
  const firstCol = X0 + 0.5, lastCol = X0 + 1 + (g.nbx - 1) * (BW + G) - 1 + 0.5;
  const firstRow = Y0 + 0.5, lastRow = Y0 + 1 + (g.nby - 1) * (BH + G) - 1 + 0.5;
  const left = missing === 0 || missing === 3, top = missing === 0 || missing === 1;
  if ((!left && g.nbx < 2) || (!top && g.nby < 2)) return null;
  const xc = left ? firstCol : lastCol, yr = top ? firstRow : lastRow;
  const cc = g.cornerCenters();
  const keep = [0, 1, 2, 3].filter(i => i !== missing);
  const H0 = perspective(cc, corners);
  const xFar = left ? X0 + g.Wd - 2 : X0 + 3, yFar = top ? Y0 + g.Hd - 2 : Y0 + 3;
  const hl = trackLine(blur, project(H0, xFar, yr), project(H0, xc, yr), cell);
  const vl = trackLine(blur, project(H0, xc, yFar), project(H0, xc, yr), cell);
  if (!hl || !vl) return null;
  const p = intersect(hl, vl);
  if (!p) return null;
  return [keep.map(i => cc[i]).concat([[xc, yr]]), keep.map(i => corners[i]).concat([p])];
}

// ------------------------------------------------------------------ refinement

function lineOffsets(norm, H, corr, px, py, alongX, window, step, center) {
  const nd = Math.ceil((2 * window + 1e-9) / step);
  const d = Array.from({ length: nd }, (_, i) => center - window + i * step);
  const nseg = 13, np_ = px.length;
  const X = new Float64Array(np_ * nd * nseg), Y = new Float64Array(X.length);
  let t = 0;
  for (let i = 0; i < np_; i++) for (let j = 0; j < nd; j++) for (let k = 0; k < nseg; k++, t++) {
    const s = k - 6;
    if (alongX) { X[t] = px[i] + s; Y[t] = py[i] + d[j]; }
    else { X[t] = px[i] + d[j]; Y[t] = py[i] + s; }
  }
  const [cx, cy] = corr(X, Y);
  const off = new Float64Array(np_), strength = new Float64Array(np_);
  const dark = new Float64Array(nd);
  t = 0;
  for (let i = 0; i < np_; i++) {
    for (let j = 0; j < nd; j++) {
      let s = 0, c = 0;
      for (let k = 0; k < nseg; k++, t++) {
        const [ix, iy] = project(H, cx[t], cy[t]);
        const v = sampleAt(norm, ix, iy);
        if (!Number.isNaN(v)) { s += 1 - v; c++; }
      }
      dark[j] = c ? s / c : NaN;
    }
    const med = median(dark);
    let top = -Infinity, bi = 0;
    const dk = Array.from(dark, v => Number.isNaN(v) ? -1 : v);
    for (let j = 0; j < nd; j++) if (dk[j] > top) { top = dk[j]; bi = j; }
    let j0 = bi, j1 = bi;
    while (j0 > 0 && dk[j0 - 1] >= top - 0.03) j0--;
    while (j1 < nd - 1 && dk[j1 + 1] >= top - 0.03) j1++;
    off[i] = 0.5 * (d[j0] + d[j1]);
    const st = top - med;
    strength[i] = Number.isNaN(st) ? 0 : st;
  }
  return [off, strength];
}

function consistent(o, tol = 1.0) {
  return Array.from(o, (v, j) => Math.abs(v - median(o.slice(Math.max(0, j - 2), j + 3))) <= tol);
}

/** Linear interpolation over a Delaunay triangulation, nearest value outside (like griddata). */
function griddata(pts, vals, gw, gh) {
  const out = new Float64Array(gw * gh).fill(NaN);
  const n = vals.length;
  if (n >= 3) {
    const coords = new Float64Array(2 * n);
    pts.forEach((p, i) => { coords[2 * i] = p[0]; coords[2 * i + 1] = p[1]; });
    let tri = null;
    try { tri = new Delaunator(coords).triangles; } catch { tri = null; }
    if (tri) for (let t = 0; t < tri.length; t += 3) {
      const a = tri[t], b = tri[t + 1], c = tri[t + 2];
      const ax = coords[2 * a], ay = coords[2 * a + 1], bx = coords[2 * b], by = coords[2 * b + 1];
      const cx = coords[2 * c], cy = coords[2 * c + 1];
      const den = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy);
      if (Math.abs(den) < 1e-12) continue;
      const x0 = Math.max(0, Math.ceil(Math.min(ax, bx, cx) - 1e-9)), x1 = Math.min(gw - 1, Math.floor(Math.max(ax, bx, cx) + 1e-9));
      const y0 = Math.max(0, Math.ceil(Math.min(ay, by, cy) - 1e-9)), y1 = Math.min(gh - 1, Math.floor(Math.max(ay, by, cy) + 1e-9));
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const l1 = ((by - cy) * (x - cx) + (cx - bx) * (y - cy)) / den;
        const l2 = ((cy - ay) * (x - cx) + (ax - cx) * (y - cy)) / den;
        const l3 = 1 - l1 - l2;
        if (l1 < -1e-9 || l2 < -1e-9 || l3 < -1e-9) continue;
        out[y * gw + x] = l1 * vals[a] + l2 * vals[b] + l3 * vals[c];
      }
    }
  }
  // nearest value where the triangulation doesn't reach (bucketed search)
  if (n) {
    const B = 8, bw = Math.ceil(gw / B) + 1, bh = Math.ceil(gh / B) + 1;
    const buckets = Array.from({ length: bw * bh }, () => []);
    pts.forEach((p, i) => {
      const bx = Math.min(bw - 1, Math.max(0, Math.floor(p[0] / B))), by = Math.min(bh - 1, Math.max(0, Math.floor(p[1] / B)));
      buckets[by * bw + bx].push(i);
    });
    for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) {
      if (!Number.isNaN(out[y * gw + x])) continue;
      const bx = Math.floor(x / B), by = Math.floor(y / B);
      let best = -1, bd = Infinity;
      for (let ring = 0; ring < Math.max(bw, bh); ring++) {
        for (let yy = by - ring; yy <= by + ring; yy++) for (let xx = bx - ring; xx <= bx + ring; xx++) {
          if (Math.max(Math.abs(yy - by), Math.abs(xx - bx)) !== ring || yy < 0 || xx < 0 || yy >= bh || xx >= bw) continue;
          for (const i of buckets[yy * bw + xx]) {
            const dd = (pts[i][0] - x) ** 2 + (pts[i][1] - y) ** 2;
            if (dd < bd) { bd = dd; best = i; }
          }
        }
        if (best >= 0 && (ring * B) ** 2 > bd) break;
      }
      out[y * gw + x] = vals[best];
    }
  } else out.fill(0);
  return out;
}

function buildCorrection(norm0, cand) {
  const g = new Geometry(cand.nbx, cand.nby);
  const H = cand.H;
  const identity = (x, y) => [x, y];
  const hrows = [Y0], vcols = [X0];
  for (let by = 1; by < g.nby; by++) hrows.push(Y0 + 1 + by * (BH + G) - 1);
  for (let bx = 1; bx < g.nbx; bx++) vcols.push(X0 + 1 + bx * (BW + G) - 1);
  const hx = [], vy = [];
  for (let x = X0 + 1 + 7; x < X0 + 1 + g.Wd - 6; x += 7) hx.push(x);
  for (let y = Y0 + 1 + 7; y < Y0 + 1 + g.Hd - 6; y += 7) vy.push(y);
  const cellPx = dist2(cand.corners[1], cand.corners[0]) / (g.Wd + X0 + 1);
  const norm = blurred(norm0, Math.max(0.5, cellPx / 4));

  const measureLines = (corr, lines, alongPts, horizontal, window, step, sequential) => {
    const pts = [], offs = [];
    let prev = 0;
    for (const ln of lines) {
      const px = alongPts.map(a => horizontal ? a : ln + 0.5), py = alongPts.map(a => horizontal ? ln + 0.5 : a);
      const [o, st] = lineOffsets(norm, H, corr, px, py, horizontal, window, step, sequential ? prev : 0);
      const cons = consistent(Array.from(o));
      const ok = Array.from(o, (_, i) => st[i] > 0.15 && cons[i]);
      const nok = ok.filter(Boolean).length;
      if (nok >= Math.max(2, Math.floor(o.length / 3))) {
        if (sequential) prev = median(Array.from(o).filter((_, i) => ok[i]));
        for (let i = 0; i < o.length; i++) if (ok[i]) { pts.push([px[i], py[i]]); offs.push(o[i]); }
      }
    }
    return [pts, offs];
  };
  const measure = (corr, window, step, sequential = false) => {
    const [hp, dy] = measureLines(corr, hrows, hx, true, window, step, sequential);
    const [vp, dx] = measureLines(corr, vcols, vy, false, window, step, sequential);
    return [hp, dy, vp, dx];
  };

  const gw = g.W + 1, gh = g.H + 1, N = gw * gh;
  const GX = new Float64Array(N), GY = new Float64Array(N);
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) { GX[y * gw + x] = x; GY[y * gw + x] = y; }

  const separable = (pts, vals, acrossY, anchors) => {
    const out = new Float64Array(N);
    if (!pts.length) return out;
    const groups = new Map();
    pts.forEach((p, i) => {
      const key = Math.round((acrossY ? p[1] : p[0]) * 1000) / 1000;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push([acrossY ? p[0] : p[1], vals[i]]);
    });
    const nAlong = acrossY ? gw : gh, nAcross = acrossY ? gh : gw;
    let keys = [], profs = [];
    for (const [k, list] of groups) {
      list.sort((a, b) => a[0] - b[0]);
      const xp = list.map(v => v[0]), fp = list.map(v => v[1]);
      keys.push(k);
      profs.push(Float64Array.from({ length: nAlong }, (_, i) => interp(i, xp, fp)));
    }
    for (const a of anchors) { keys.push(a); profs.push(new Float64Array(nAlong)); }
    const order = keys.map((_, i) => i).sort((i, j) => keys[i] - keys[j]);
    keys = order.map(i => keys[i]); profs = order.map(i => profs[i]);
    const col = new Float64Array(keys.length);
    for (let j = 0; j < nAlong; j++) {
      for (let t = 0; t < keys.length; t++) col[t] = profs[t][j];
      for (let i = 0; i < nAcross; i++) {
        const v = interp(i, keys, col);
        if (acrossY) out[i * gw + j] = v; else out[j * gw + i] = v;
      }
    }
    return out;
  };

  const field = (pts, vals) => {
    if (!pts.length) return new Float64Array(N);
    return griddata(pts, vals, gw, gh);
  };

  const make = (hp, dy, vp, dx, base, swap = false) => {
    const cc = g.cornerCenters();
    let fy, fx;
    if (swap) { fy = field(hp, dy); fx = field(vp, dx); }
    else {
      fy = separable(hp, dy, true, [cc[0][1], cc[2][1]]);
      fx = separable(vp, dx, false, [cc[0][0], cc[1][0]]);
    }
    const [bx, by] = base(GX, GY);
    const tx = new Float64Array(N), ty = new Float64Array(N);
    for (let i = 0; i < N; i++) { tx[i] = bx[i] + fx[i]; ty[i] = by[i] + fy[i]; }
    return (x, y) => {
      const n = x.length, ox = new Float64Array(n), oy = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        const xi = x[i], yi = y[i];
        const xc = Math.min(Math.max(xi, 0), gw - 1), yc = Math.min(Math.max(yi, 0), gh - 1);
        let x0 = Math.floor(xc), y0 = Math.floor(yc);
        if (x0 >= gw - 1) x0 = gw - 2;
        if (y0 >= gh - 1) y0 = gh - 2;
        const fxx = xc - x0, fyy = yc - y0, o = y0 * gw + x0;
        const vx = (tx[o] * (1 - fxx) + tx[o + 1] * fxx) * (1 - fyy) + (tx[o + gw] * (1 - fxx) + tx[o + gw + 1] * fxx) * fyy;
        const vy2 = (ty[o] * (1 - fxx) + ty[o + 1] * fxx) * (1 - fyy) + (ty[o + gw] * (1 - fxx) + ty[o + gw + 1] * fxx) * fyy;
        ox[i] = vx + (xi - Math.min(Math.max(xi, 0), g.W));
        oy[i] = vy2 + (yi - Math.min(Math.max(yi, 0), g.H));
      }
      return [ox, oy];
    };
  };

  const convSame = (a, M) => {         // np.convolve(a, ones(M), 'same')
    const n = a.length, out = new Float64Array(n), off = (M - 1) >> 1;
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let j = i + off - M + 1; j <= i + off; j++) if (j >= 0 && j < n) s += a[j];
      out[i] = s;
    }
    return out;
  };

  const rulers = (corr) => {
    const step = 0.25;
    const outY = [[], []], outX = [[], []];
    const vr = [[X0 - 1, Y0, Y0 + g.Hd + 1, Y0]];
    for (let bx = 1; bx < g.nbx; bx++) vr.push([X0 + 1 + bx * (BW + G) - G, Y0 + 1, Y0 + 1 + g.Hd, Y0 + 1]);
    const hr = [[Y0 - 1, X0, X0 + g.Wd + 1, X0]];
    for (let by = 1; by < g.nby; by++) hr.push([Y0 + 1 + by * (BH + G) - G, X0 + 1, X0 + 1 + g.Wd, X0 + 1]);
    for (const [vertical, specs, sink] of [[true, vr, outY], [false, hr, outX]]) {
      for (const [fixed, a0, a1, dark0] of specs) {
        const nt = Math.ceil((a1 - a0) / step);
        const t = Float64Array.from({ length: nt }, (_, i) => a0 + i * step + step / 2);
        const fxv = new Float64Array(nt).fill(fixed + 0.5);
        const [cx, cy] = vertical ? corr(fxv, t) : corr(t, fxv);
        const v = new Float64Array(nt);
        for (let i = 0; i < nt; i++) { const [ix, iy] = project(H, cx[i], cy[i]); v[i] = sampleAt(norm, ix, iy); }
        const mean = nanmean(v), fillv = Number.isNaN(mean) ? 0.5 : mean;
        let prof = Float64Array.from(v, x => 1 - (Number.isNaN(x) ? fillv : x));
        const sm = convSame(prof, 8);
        prof = Float64Array.from(prof, (x, i) => x - sm[i] / 8);
        const re = new Float64Array(nt), im = new Float64Array(nt), ab = new Float64Array(nt);
        for (let i = 0; i < nt; i++) {
          const ph = -Math.PI * (t[i] - (dark0 + 0.5));
          re[i] = prof[i] * Math.cos(ph); im[i] = prof[i] * Math.sin(ph); ab[i] = Math.abs(prof[i]);
        }
        const zr = convSame(re, 17), zi = convSame(im, 17), za = convSame(ab, 17);
        for (let c = a0 + 3; c < a1 - 3; c++) {
          const center = c + 0.5;
          const idx = Math.min(Math.max(Math.trunc((center - a0) / step), 0), nt - 1);
          const amp = Math.hypot(zr[idx], zi[idx]) / Math.max(za[idx], 1e-6);
          if (amp > 0.35) {
            const delta = -Math.atan2(zi[idx], zr[idx]) / Math.PI;
            sink[0].push(vertical ? [fixed + 0.5, center] : [center, fixed + 0.5]);
            sink[1].push(delta);
          }
        }
      }
    }
    return [outY[0], outY[1], outX[0], outX[1]];
  };

  let [hp, dy, vp, dx] = measure(identity, Math.min(BW, BH) * 0.45, 0.25, true);
  const corr1 = make(hp, dy, vp, dx, identity);
  [hp, dy, vp, dx] = measure(corr1, 1.5, 0.05);
  const corr2 = make(hp, dy, vp, dx, corr1);
  const [ry, rdy, rx, rdx] = rulers(corr2);
  if (rdy.length < 20 || rdx.length < 20) return corr2;
  return make(ry, rdy, rx, rdx, corr2, true);
}

// ------------------------------------------------------------------ cells

/** How colored each pixel is after per-channel white balance: 0 for paper and black toner. */
export function chromaMap(r, g, b) {
  const n = [r, g, b].map(ch => normalize(ch, 20));
  const out = img(r.w, r.h);
  for (let i = 0; i < out.data.length; i++) {
    const a = n[0].data[i], bb = n[1].data[i], c = n[2].data[i];
    out.data[i] = Math.max(a, bb, c) - Math.min(a, bb, c);
  }
  return out;
}

const COLORED_TRUST = 0.3;   // confidence factor for colored cells

/** A smooth local level of c over the cells in mask: per tile of cells a low percentile, so a
 *  stain covering most of a tile doesn't raise it; tiles without enough cells take the median. */
function localLevel(c, mask, W, H, tile = 32, pct = 10) {
  const ty = Math.ceil(H / tile), tx = Math.ceil(W / tile);
  const level = new Float64Array(ty * tx).fill(NaN);
  for (let i = 0; i < ty; i++) for (let j = 0; j < tx; j++) {
    const vals = [];
    for (let r = i * tile; r < Math.min(H, (i + 1) * tile); r++)
      for (let cc = j * tile; cc < Math.min(W, (j + 1) * tile); cc++) if (mask[r * W + cc]) vals.push(c[r * W + cc]);
    if (vals.length >= 20) level[i * tx + j] = percentile(Float64Array.from(vals).sort(), pct);
  }
  const known = Array.from(level).filter(v => !Number.isNaN(v));
  if (!known.length) return new Float64Array(W * H);
  const fillv = median(known);
  for (let k = 0; k < level.length; k++) if (Number.isNaN(level[k])) level[k] = fillv;
  // 3 x 3 box blur over the tiles, edges replicated
  const sm = new Float64Array(ty * tx);
  const cl = (v, m) => Math.min(m - 1, Math.max(0, v));
  for (let i = 0; i < ty; i++) for (let j = 0; j < tx; j++) {
    let s = 0;
    for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) s += level[cl(i + di, ty) * tx + cl(j + dj, tx)];
    sm[i * tx + j] = s / 9;
  }
  // bilinear back to cells (pixel centers, as OpenCV's resize)
  const out = new Float64Array(W * H);
  for (let r = 0; r < H; r++) {
    const fy = Math.min(ty - 1, Math.max(0, (r + 0.5) / tile - 0.5)), y0 = Math.floor(fy), y1 = Math.min(ty - 1, y0 + 1), wy = fy - y0;
    for (let cc = 0; cc < W; cc++) {
      const fx = Math.min(tx - 1, Math.max(0, (cc + 0.5) / tile - 0.5)), x0 = Math.floor(fx), x1 = Math.min(tx - 1, x0 + 1), wx = fx - x0;
      out[r * W + cc] = (sm[y0 * tx + x0] * (1 - wx) + sm[y0 * tx + x1] * wx) * (1 - wy)
                      + (sm[y1 * tx + x0] * (1 - wx) + sm[y1 * tx + x1] * wx) * wy;
    }
  }
  return out;
}

function readCells(norm, cand, refine, chroma = null) {
  const g = new Geometry(cand.nbx, cand.nby);
  const n = g.W * g.H;
  let x = new Float64Array(n), y = new Float64Array(n);
  for (let r = 0; r < g.H; r++) for (let c = 0; c < g.W; c++) { x[r * g.W + c] = c + 0.5; y[r * g.W + c] = r + 0.5; }
  if (refine) [x, y] = buildCorrection(norm, cand)(x, y);
  const cellPx = dist2(cand.corners[1], cand.corners[0]) / (g.Wd + X0 + 1);
  const blur = blurred(norm, Math.max(0.5, cellPx / 4));
  const v = new Float64Array(n);
  const vals = [];
  for (let i = 0; i < n; i++) {
    const [ix, iy] = project(cand.H, x[i], y[i]);
    v[i] = sampleAt(blur, ix, iy);
    if (!Number.isNaN(v[i])) vals.push(v[i]);
  }
  if (!vals.length) throw new DuoScriptError("page outside the image");
  const sorted = Float64Array.from(vals).sort();
  let thr = 0.5 * (percentile(sorted, 5) + percentile(sorted, 95));
  let darkMean = NaN, lightMean = NaN;
  for (let it = 0; it < 20; it++) {
    let sd = 0, nd = 0, sl = 0, nl = 0;
    for (const val of vals) { if (val < thr) { sd += val; nd++; } else { sl += val; nl++; } }
    if (!nd || !nl) { darkMean = lightMean = NaN; break; }
    darkMean = sd / nd; lightMean = sl / nl;
    const nw = 0.5 * (darkMean + lightMean);
    if (Math.abs(nw - thr) < 1e-4) break;
    thr = nw;
  }
  const hasBoth = !Number.isNaN(darkMean);
  const cells = new Uint8Array(n).fill(2), conf = new Float32Array(n);
  const half = 0.5 * (hasBoth ? lightMean - darkMean : 1.0);
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(v[i])) { conf[i] = 0; continue; }
    cells[i] = v[i] < thr ? 1 : 0;
    conf[i] = Math.min(1, Math.max(0, Math.abs(v[i] - thr) / Math.max(half, 1e-3)));
  }
  // data cells alternate between ink and paper; a hole, a patch or a torn-off piece doesn't
  const W = g.W, Hh = g.H;
  const data = new Uint8Array(n);
  let sum = 0, cnt = 0;
  for (let r = Y0 + 1; r < Y0 + 1 + g.Hd; r++) for (let c = X0 + 1; c < X0 + 1 + g.Wd; c++) {
    data[r * W + c] = 1;
    sum += Number.isNaN(v[r * W + c]) ? thr : v[r * W + c]; cnt++;
  }
  const meanData = cnt ? sum / cnt : thr;
  const fill = new Float64Array(n);
  for (let i = 0; i < n; i++) fill[i] = data[i] ? (Number.isNaN(v[i]) ? thr : v[i]) : meanData;
  const refl = (i, m) => (i < 0 ? -i - 1 : i >= m ? 2 * m - i - 1 : i);
  const contrast = hasBoth ? lightMean - darkMean : 1.0;
  const flat = new Uint8Array(n);
  for (let r = 0; r < Hh; r++) for (let c = 0; c < W; c++) {
    let s = 0, s2 = 0;
    for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) {
      const f = fill[refl(r + dr, Hh) * W + refl(c + dc, W)];
      s += f; s2 += f * f;
    }
    const m = s / 25, sd = Math.sqrt(Math.max(s2 / 25 - m * m, 0));
    if (sd < 0.18 * contrast && data[r * W + c]) flat[r * W + c] = 1;
  }
  for (let r = 0; r < Hh; r++) for (let c = 0; c < W; c++) {
    if (!data[r * W + c]) continue;
    let any = false;
    for (let dr = -2; dr <= 2 && !any; dr++) for (let dc = -2; dc <= 2; dc++) {
      const rr = r + dr, c2 = c + dc;
      if (rr >= 0 && rr < Hh && c2 >= 0 && c2 < W && flat[rr * W + c2]) { any = true; break; }
    }
    if (any) { cells[r * W + c] = 2; conf[r * W + c] = 0; }
  }
  if (chroma) {
    // colored cells (pen, marker, coffee) are likely damage, not data
    const cb = blurred(chroma, Math.max(0.5, cellPx / 3));
    const cv = new Float64Array(n).fill(NaN), cd = [];
    for (let i = 0; i < n; i++) {
      const [ix, iy] = project(cand.H, x[i], y[i]);
      cv[i] = sampleAt(cb, ix, iy);
      if (data[i] && !Number.isNaN(cv[i])) cd.push(cv[i]);
    }
    if (cd.length) {
      const med = median(cd), mad = median(cd.map(v => Math.abs(v - med)));
      const t0 = Math.max(0.035, med + 3.5 * mad);
      const t = new Float64Array(n).fill(t0);
      // under uneven light the black toner itself can look tinted in part of the photo:
      // there, raise the bar for dark cells in proportion to how tinted the toner is around them
      const dark = new Uint8Array(n), dv = [];
      for (let i = 0; i < n; i++) if (data[i] && cells[i] === 1 && !Number.isNaN(cv[i])) { dark[i] = 1; dv.push(cv[i]); }
      if (dv.length >= 100) {
        const level = localLevel(cv, dark, W, Hh);
        const ref = Math.max(percentile(Float64Array.from(dv).sort(), 10), 1e-3);
        for (let i = 0; i < n; i++) if (dark[i]) t[i] *= Math.max(1, level[i] / ref);
      }
      const col = new Uint8Array(n);
      for (let i = 0; i < n; i++) if (cv[i] > t[i]) col[i] = 1;
      // a pen stroke or a stain is a connected area; single colored cells are JPEG noise
      const seen = new Uint8Array(n), stack = [];
      for (let i0 = 0; i0 < n; i0++) {
        if (!col[i0] || seen[i0]) continue;
        const comp = [];
        stack.push(i0); seen[i0] = 1;
        while (stack.length) {
          const i = stack.pop(); comp.push(i);
          const r = Math.floor(i / W), c = i % W;
          for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
            const rr = r + dr, c2 = c + dc, j = rr * W + c2;
            if (rr >= 0 && rr < Hh && c2 >= 0 && c2 < W && col[j] && !seen[j]) { seen[j] = 1; stack.push(j); }
          }
        }
        if (comp.length < 6) for (const i of comp) col[i] = 0;
      }
      // the edge of a stroke is only partly colored but just as damaged: grow by two cells
      const grown = new Uint8Array(n);
      let count = 0, ndata = 0;
      for (let r = 0; r < Hh; r++) for (let c = 0; c < W; c++) {
        const i = r * W + c;
        if (data[i]) ndata++;
        if (!data[i]) continue;
        let hit = false;
        for (let dr = -2; dr <= 2 && !hit; dr++) for (let dc = -2; dc <= 2; dc++) {
          const rr = r + dr, c2 = c + dc;
          if (rr >= 0 && rr < Hh && c2 >= 0 && c2 < W && col[rr * W + c2]) { hit = true; break; }
        }
        if (hit) { grown[i] = 1; count++; }
      }
      // trust them less rather than throw them away: under a see-through stain like coffee the
      // dots are still readable, and under opaque marker the soft decoding and the retry search
      // correct them (a fully covered area is already erased as flat)
      if (count < 0.4 * ndata) for (let i = 0; i < n; i++) if (grown[i]) conf[i] *= COLORED_TRUST;
    }
  }
  return { cells, conf };
}

// ------------------------------------------------------------------ main entry

/**
 * Decode a DuoScript page from a gray image { w, h, data } with values 0..1.
 * onProgress(key, vars) is called between steps, with a text key from i18n/en.json.
 */
export function decodeImage(gray0, { refine = true, tries = 6, onProgress = () => {}, rgb = null } = {}) {
  const pad = Math.max(16, Math.floor(Math.min(gray0.w, gray0.h) / 10));
  const gray = copyMakeBorderReplicate(gray0, pad);
  let chroma = null;
  if (rgb) {
    onProgress("status.stains");
    chroma = chromaMap(...rgb.map(ch => copyMakeBorderReplicate(ch, pad)));
  }
  const errors = [];
  for (const frac of [20, 3]) {
    onProgress(frac === 20 ? "status.light" : "status.wider");
    const norm = normalize(gray, frac);
    // look for the corner squares on a smaller copy: it smooths away the toner texture
    // inside a printed square, whatever the resolution of the photo
    const sc = Math.min(1, DETECT_SIDE / Math.max(norm.w, norm.h));
    const small = sc < 1 ? resizeArea(norm, Math.round(norm.w * sc), Math.round(norm.h * sc)) : norm;
    const u8 = new Uint8Array(small.data.length);
    for (let i = 0; i < u8.length; i++) u8[i] = Math.trunc(Math.min(1, Math.max(0, small.data[i])) * 255);
    const t = otsu(u8);
    const ink = new Uint8Array(u8.length);
    for (let i = 0; i < u8.length; i++) ink[i] = u8[i] <= t ? 1 : 0;
    let quad, missing, cell;
    try {
      onProgress("status.corners");
      const cs = findCornerSquares(ink, small.w, small.h, Math.trunc(pad * sc));
      const sx = norm.w / small.w, sy = norm.h / small.h;
      cell = cs.cell * (sx + sy) / 2;
      ({ quad, missing } = orderQuad(cs.centers.map(([x, y]) => [(x + 0.5) * sx - 0.5, (y + 0.5) * sy - 0.5])));
    } catch (e) {
      if (!(e instanceof DuoScriptError)) throw e;
      errors.push(e.message);
      continue;
    }
    const cands = candidates(norm, quad, cell, missing).slice(0, tries);
    for (const cand of cands) {
      for (const ref of refine ? [true, false] : [false]) {
        try {
          onProgress(ref ? "status.reading" : "status.readingNoLines", { nbx: cand.nbx, nby: cand.nby });
          const { cells, conf } = readCells(norm, cand, ref, chroma);
          const res = decodeCells(cells, cand.nbx, cand.nby, conf);
          if (res.corrected > 0.4 * layout(cand.nbx, cand.nby).ncw) throw new DuoScriptError("too many corrections – wrong grid?");
          return res;
        } catch (e) {
          if (!(e instanceof DuoScriptError)) throw e;
          errors.push(`${cand.nbx}x${cand.nby} score ${cand.score.toFixed(2)}: ${e.message}`);
        }
      }
    }
  }
  throw new DuoScriptError("could not decode: " + errors.slice(0, 4).join("; "));
}

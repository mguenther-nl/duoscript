"""Read a DuoScript page from a scan or a photo.

Steps:
1. Normalize lighting and find the corner squares (the four largest solid
   areas, found with a distance transform, so no cell size is needed).
   Three squares are enough; the fourth is completed as a parallelogram.
2. Try the four possible orientations and nearby block counts; map the page
   grid with a homography and keep the candidate whose solid lines (outer top
   and left, and the line beside every inner ruler) are darkest.
3. Refine: find every solid line near its predicted position and build a
   smooth correction field, so stretch from an uneven hand scan or a curled
   page is followed block by block.
4. Sample every cell center. Cells close to the threshold are marked as
   erased, which the Hamming decoder handles better than a wrong guess.
"""
from __future__ import annotations

import warnings
from dataclasses import dataclass

import cv2
import numpy as np
from scipy.interpolate import griddata
from scipy import ndimage
from scipy.ndimage import map_coordinates

from .codec import DecodeResult, DuoScriptError, decode_cells
from .format import BH, BW, F, G, X0, Y0, Geometry

MAX_SIDE = 2800           # larger images are scaled down first (same as the web reader)
DETECT_SIDE = 1600        # corner squares are looked for at this size at most
MAX_BLOCKS = 32


@dataclass
class Candidate:
    score: float
    nbx: int
    nby: int
    corners: np.ndarray       # image points for TL, TR, BR, BL corner centers
    H: np.ndarray             # page cells (x, y) -> image (x, y)
    miss: int = -1            # index of a corner that was not found but estimated


# ------------------------------------------------------------------ helpers

def _load_gray(image) -> np.ndarray:
    if isinstance(image, (str, bytes)) or hasattr(image, "__fspath__"):
        from PIL import Image
        img = Image.open(image).convert("L")
        image = np.array(img)
    a = np.asarray(image)
    if a.ndim == 3:
        a = cv2.cvtColor(a, cv2.COLOR_RGB2GRAY)
    return a.astype(np.float32) / (255.0 if a.dtype == np.uint8 else 1.0)


def _load_color(image) -> np.ndarray | None:
    """The image as RGB floats, or None for gray images."""
    if isinstance(image, (str, bytes)) or hasattr(image, "__fspath__"):
        from PIL import Image
        img = Image.open(image)
        if img.mode in ("1", "L", "LA", "I", "I;16", "F"):
            return None
        image = np.array(img.convert("RGB"))
    a = np.asarray(image)
    if a.ndim != 3 or a.shape[2] < 3:
        return None
    return a[..., :3].astype(np.float32) / (255.0 if a.dtype == np.uint8 else 1.0)


def _chroma(rgb: np.ndarray) -> np.ndarray:
    """How colored each pixel is after white balance: 0 for paper and black toner.

    Printed DuoScript is black on white; a pen stroke, a coffee stain or a colored marker
    is not. Each channel is divided by its own local paper level, so tinted light cancels out.
    """
    chans = [_normalize(rgb[..., c], 20) for c in range(3)]
    return (np.maximum(np.maximum(chans[0], chans[1]), chans[2])
            - np.minimum(np.minimum(chans[0], chans[1]), chans[2])).astype(np.float32)


def _normalize(gray: np.ndarray, frac: float = 20) -> np.ndarray:
    """Divide by a smooth estimate of the paper brightness: 1 = paper, 0 = ink.

    frac sets the window (image size / frac). A small window follows uneven light in
    photos; a large one is needed when the corner squares fill much of the image.
    """
    small = cv2.resize(gray, None, fx=0.25, fy=0.25, interpolation=cv2.INTER_AREA)
    k = max(5, int(min(small.shape) / frac) | 1)
    paper = cv2.dilate(small, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k)))
    paper = cv2.GaussianBlur(paper, (0, 0), k / 2)
    paper = cv2.resize(paper, (gray.shape[1], gray.shape[0]), interpolation=cv2.INTER_LINEAR)
    return np.clip(gray / np.maximum(paper, 1e-3), 0, 1.2)


def _project(H: np.ndarray, x: np.ndarray, y: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    w = H[2, 0] * x + H[2, 1] * y + H[2, 2]
    return (H[0, 0] * x + H[0, 1] * y + H[0, 2]) / w, (H[1, 0] * x + H[1, 1] * y + H[1, 2]) / w


def _sample(img: np.ndarray, x: np.ndarray, y: np.ndarray) -> np.ndarray:
    """Bilinear sample; outside the image -> NaN."""
    shp = np.shape(x)
    fx = np.asarray(x, np.float32).ravel()
    fy = np.asarray(y, np.float32).ravel()
    n = fx.size
    cols = 1024
    rows = -(-n // cols)
    pad = rows * cols - n
    mx = np.concatenate([fx, np.full(pad, -10, np.float32)]).reshape(rows, cols)
    my = np.concatenate([fy, np.full(pad, -10, np.float32)]).reshape(rows, cols)
    v = cv2.remap(img, mx, my, cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=np.nan)
    return v.ravel()[:n].reshape(shp)


# ------------------------------------------------------------------ corners

def _single_dark_arc(dark: np.ndarray, max_len: int) -> bool:
    if not dark.any():
        return True
    if dark.all():
        return False
    k = int(np.argmin(dark))                       # rotate so the sequence starts on a light sector
    d = np.roll(dark, -k)
    runs, cur = [], 0
    for v in d:
        if v:
            cur += 1
        elif cur:
            runs.append(cur); cur = 0
    if cur:
        runs.append(cur)
    runs = [r for r in runs if r > 1]              # ignore single noisy sectors
    return len(runs) <= 1 and (not runs or runs[0] <= max_len)


def _find_corner_squares(ink: np.ndarray, margin: int = 0) -> tuple[np.ndarray, float]:
    """Return up to four square centers (x, y) and the cell size in pixels.

    A corner square is a solid blob: the distance transform peaks in its middle,
    a disk inside it is fully dark, and a ring just outside it is mostly light
    (white margin on three sides). That rules out dark background and data.
    """
    ink = ink.astype(np.uint8)
    h, w = ink.shape
    # printed squares often look speckled in a photo (toner texture, glare): close small
    # holes before measuring how solid a blob is; the ring test below still uses the raw mask
    k = max(3, int(round(min(h, w) / 400)) | 1)
    solid = cv2.morphologyEx(ink, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k)))
    # and fill what's left by majority: a pixel inside a mostly dark 5 x 5 area counts as dark
    solid = solid | (cv2.blur(ink.astype(np.float32), (5, 5)) > 0.5).astype(np.uint8)
    dist = cv2.distanceTransform(solid, cv2.DIST_L2, 5)
    mx = ndimage.maximum_filter(dist, size=9)
    ys, xs = np.nonzero((dist == mx) & (dist >= 3))
    d = dist[ys, xs]
    order = np.argsort(-d)[:5000]
    ys, xs, d = ys[order], xs[order], d[order]
    ang = np.linspace(0, 2 * np.pi, 48, endpoint=False)
    cands = []
    taken = []
    seen = np.zeros((h // 8 + 1, w // 8 + 1), bool)          # coarse map of places already judged
    for y, x, r in zip(ys, xs, d):
        if seen[y // 8, x // 8] or len(cands) >= 12:
            continue
        if not (margin <= y < h - margin and margin <= x < w - margin):
            continue                                # in the padding added around the image
        rr = int(max(1, r // 8))
        seen[max(0, y // 8 - rr):y // 8 + rr + 1, max(0, x // 8 - rr):x // 8 + rr + 1] = True
        if any((x - tx) ** 2 + (y - ty) ** 2 < (1.5 * tr) ** 2 for tx, ty, tr in taken):
            continue
        def at(rr, a, m=ink):                       # outside the image counts as light
            yy, xx = int(y + rr * np.sin(a)), int(x + rr * np.cos(a))
            return m[yy, xx] if 0 <= yy < h and 0 <= xx < w else 0
        inner = [at(rr, a, solid) for rr in (0.5 * r, 0.9 * r) for a in ang]
        ring = np.array([[at(rr, a) for a in ang] for rr in (1.6 * r, 1.9 * r, 2.2 * r)]).mean(0) > 0.5
        fill = float(np.mean(inner))
        # around a corner square it is light, except toward the code (one diagonal): the dark
        # part of the ring must be a single arc of at most 135 degrees. A band, a stripe or a
        # large dark area fails this.
        if fill > 0.92 and _single_dark_arc(ring, max_len=len(ang) * 135 // 360):
            cands.append((float(r), x, y))
            taken.append((x, y, r))
    if not cands:
        raise DuoScriptError("no corner squares found")
    # the four corner squares have the same size: take the largest group of similar sizes
    # (a dark torn-off area can look like one giant square, but it has no three siblings)
    # Small specks never form the group if there are clearly bigger blobs: the squares are
    # the largest solid things on the page apart from a dark background.
    sizes = sorted((c[0] for c in cands), reverse=True)
    floor = 0.5 * sizes[1] if len(sizes) > 1 else 0.0
    best, best_ref = [], 0.0
    for ref, _, _ in cands:                         # largest size that has at least three of a kind
        group = [c for c in cands if 0.75 * ref <= c[0] <= 1.33 * ref]
        if len(group) >= 3 and ref > best_ref and ref >= floor:
            best, best_ref = sorted(group, key=lambda c: abs(c[0] - ref))[:4], ref
    if not best:
        cands.sort(key=lambda c: -c[0])
        best = [c for c in cands if c[0] > 0.55 * cands[0][0]][:4]
    cands = best
    # refine each center as the weighted center of its peak region
    centers = []
    for r, x, y in cands:
        y0, y1, x0, x1 = max(0, int(y - r)), int(y + r) + 1, max(0, int(x - r)), int(x + r) + 1
        win = dist[y0:y1, x0:x1]
        wgt = np.clip(win - 0.6 * r, 0, None)
        gy, gx = np.mgrid[y0:y1, x0:x1]
        centers.append([float((gx * wgt).sum() / wgt.sum()), float((gy * wgt).sum() / wgt.sum())])
    cell = 2 * float(np.median([c[0] for c in cands])) / F
    return np.array(centers), cell


def _order_quad(pts: np.ndarray) -> tuple[np.ndarray, int]:
    """Order 3 or 4 points clockwise (in image coordinates) and complete a missing fourth.

    Returns the ordered points and the index of the completed point (-1 if none).
    """
    added = len(pts) == 3
    if len(pts) == 3:
        best, idx = None, 0
        for i in range(3):                       # vertex with the widest angle is the shared corner
            a, b = pts[(i + 1) % 3] - pts[i], pts[(i + 2) % 3] - pts[i]
            ang = np.arccos(np.clip(a @ b / (np.linalg.norm(a) * np.linalg.norm(b)), -1, 1))
            if best is None or ang > best:
                best, idx = ang, i
        b = pts[idx]
        pts = np.vstack([pts, pts[(idx + 1) % 3] + pts[(idx + 2) % 3] - b])
    if len(pts) != 4:
        raise DuoScriptError(f"found {len(pts)} corner squares, need at least 3")
    c = pts.mean(axis=0)
    ang = np.arctan2(pts[:, 1] - c[1], pts[:, 0] - c[0])
    order = np.argsort(ang)                      # clockwise on screen (y points down)
    return pts[order], (int(np.nonzero(order == 3)[0][0]) if added else -1)


def _solid_line_cells(g: Geometry) -> tuple[np.ndarray, np.ndarray]:
    """Page cells (x, y) that must be black on every page: outer and inner solid lines."""
    xs, ys = [], []
    for c in range(X0, X0 + g.Wd + 1):
        xs.append(c); ys.append(Y0)
    for r in range(Y0, Y0 + g.Hd + 1):
        xs.append(X0); ys.append(r)
    for by in range(1, g.nby):
        r = Y0 + 1 + by * (BH + G) - 1
        for c in range(X0 + 1, X0 + 1 + g.Wd, 3):
            xs.append(c); ys.append(r)
    for bx in range(1, g.nbx):
        c = X0 + 1 + bx * (BW + G) - 1
        for r in range(Y0 + 1, Y0 + 1 + g.Hd, 3):
            xs.append(c); ys.append(r)
    return np.array(xs, float) + 0.5, np.array(ys, float) + 0.5


def _candidates(norm: np.ndarray, quad: np.ndarray, cell: float, missing: int = -1) -> list[Candidate]:
    out = []
    blur = cv2.GaussianBlur(norm, (0, 0), max(0.5, cell / 3)) if missing >= 0 else None
    for k in range(4):
        corners = np.roll(quad, -k, axis=0)       # assume corners[0] is top-left
        miss = (missing - k) % 4 if missing >= 0 else -1
        wpx = (np.linalg.norm(corners[1] - corners[0]) + np.linalg.norm(corners[2] - corners[3])) / 2
        hpx = (np.linalg.norm(corners[3] - corners[0]) + np.linalg.norm(corners[2] - corners[1])) / 2
        # corner centers are Wd + 13 cells apart horizontally, Hd + 13 vertically
        nbx0 = (wpx / cell - (X0 + 1) + G) / (BW + G)
        nby0 = (hpx / cell - (Y0 + 1) + G) / (BH + G)
        for nbx in range(int(round(nbx0)) - 2, int(round(nbx0)) + 3):
            for nby in range(int(round(nby0)) - 2, int(round(nby0)) + 3):
                if not (1 <= nbx <= MAX_BLOCKS and 1 <= nby <= MAX_BLOCKS):
                    continue
                g = Geometry(nbx, nby)
                H = cv2.getPerspectiveTransform(g.corner_centers().astype(np.float32), corners.astype(np.float32))
                if miss >= 0:
                    pts = _complete_corner(blur, g, corners, miss, cell)
                    if pts is not None:
                        H = cv2.getPerspectiveTransform(*pts)
                    cor = corners.copy()
                    cor[miss] = np.array(_project(H, *g.corner_centers()[miss]))
                else:
                    cor = corners
                x, y = _solid_line_cells(g)
                ix, iy = _project(H, x, y)
                v = _sample(norm, ix, iy)
                score = float(np.nanmean(v < 0.5)) if np.isfinite(v).any() else 0.0
                out.append(Candidate(score, nbx, nby, cor, H, miss))
    out.sort(key=lambda c: -c.score)
    if missing >= 0:
        # the guessed fourth corner can be far off (perspective, damage over the lines it was
        # tracked along): for the best candidates, search for the corner position at which all
        # solid lines of the code are darkest
        out = sorted((_refine_missing(norm, c, cell) for c in out[:6]), key=lambda c: -c.score) + out[6:]
    return out


def _line_contrast(norm: np.ndarray, g: Geometry, H: np.ndarray) -> float:
    """How much darker the solid lines are than the cells two cells beside them.

    Unlike plain darkness this doesn't reward lines that run through a dark area
    (a torn-off corner over a dark desk): there, line and surroundings are equally dark.
    """
    xs, ys, hor = [], [], []
    for c in range(X0, X0 + g.Wd + 1):
        xs.append(c + 0.5); ys.append(Y0 + 0.5); hor.append(True)
    for r in range(Y0, Y0 + g.Hd + 1):
        xs.append(X0 + 0.5); ys.append(r + 0.5); hor.append(False)
    for by in range(1, g.nby):
        r = Y0 + 1 + by * (BH + G) - 1
        for c in range(X0 + 1, X0 + 1 + g.Wd, 3):
            xs.append(c + 0.5); ys.append(r + 0.5); hor.append(True)
    for bx in range(1, g.nbx):
        c = X0 + 1 + bx * (BW + G) - 1
        for r in range(Y0 + 1, Y0 + 1 + g.Hd, 3):
            xs.append(c + 0.5); ys.append(r + 0.5); hor.append(False)
    x, y, hz = np.array(xs), np.array(ys), np.array(hor)
    dark = lambda v: np.nan_to_num(1 - np.clip(v, 0, 1), nan=0.0)     # outside counts as paper
    on = dark(_sample(norm, *_project(H, x, y)))
    side = [dark(_sample(norm, *_project(H, x + (~hz) * d, y + hz * d))) for d in (-2, 2)]
    return float(np.mean(on) - 0.5 * (np.mean(side[0]) + np.mean(side[1])))


def _refine_missing(norm: np.ndarray, cand: Candidate, cell: float) -> Candidate:
    g = Geometry(cand.nbx, cand.nby)
    cc = g.corner_centers().astype(np.float32)
    corners = np.array(cand.corners, np.float64)
    miss = cand.miss
    if miss < 0:
        return cand
    def score_at(p):
        c = corners.copy()
        c[miss] = p
        H = cv2.getPerspectiveTransform(cc, c.astype(np.float32))
        return _line_contrast(norm, g, H)

    best = (score_at(corners[miss]), corners[miss].copy())
    start = best[0]

    size = max(np.linalg.norm(corners[1] - corners[0]), np.linalg.norm(corners[3] - corners[0]))
    # coarse to fine: a steep photo can put the guess a third of the code away from the truth
    radius, step = 0.35 * size, max(2.0 * cell, 0.35 * size / 20)
    while True:
        c0 = best[1].copy()
        n = min(int(radius // step), 20)              # bounded effort, whatever the image
        for dy in range(-n, n + 1):
            for dx in range(-n, n + 1):
                p = c0 + (dx * step, dy * step)
                sc = score_at(p)
                if sc > best[0] + 1e-9:
                    best = (sc, p)
        if step <= 0.1 * cell:
            break
        radius, step = 1.5 * step, max(0.1 * cell, step / 4)
    if best[0] < start + 0.05:       # keep a corner that was tracked well; only fix clear misses
        return cand
    corners[miss] = best[1]
    H = cv2.getPerspectiveTransform(cc, corners.astype(np.float32))
    x, y = _solid_line_cells(g)
    v = _sample(norm, *_project(H, x, y))
    score = float(np.nanmean(v < 0.5)) if np.isfinite(v).any() else 0.0
    return Candidate(score, cand.nbx, cand.nby, corners, H, miss)



# ------------------------------------------------------------------ missing corner

def _track_line(blur: np.ndarray, start: np.ndarray, end: np.ndarray, cell: float) -> np.ndarray | None:
    """Follow a solid line in the image from start toward end; return the image points found."""
    u = (end - start) / np.linalg.norm(end - start)
    n = np.array([-u[1], u[0]])
    step = 3 * cell
    length = np.linalg.norm(end - start)
    offs = np.linspace(-2.5 * cell, 2.5 * cell, 51)
    along = np.linspace(-1.5 * cell, 1.5 * cell, 7)
    p = start.astype(float).copy()
    found, misses, walked = [], 0, 0.0
    while walked < length and misses < 6:
        q = p + step * u
        X = q[0] + offs[:, None] * n[0] + along[None, :] * u[0]
        Y = q[1] + offs[:, None] * n[1] + along[None, :] * u[1]
        v = _sample(blur, X, Y)
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", RuntimeWarning)
            dark = np.nanmean(1 - v, axis=1)
        if np.isfinite(dark).any() and np.nanmax(dark) - np.nanmedian(dark) > 0.25:
            j = int(np.nanargmax(dark))
            q = q + offs[j] * n
            found.append(q.copy())
            misses = 0
            if len(found) >= 4:                       # follow the line's own direction
                pts = np.array(found[-12:])
                vx, vy = np.linalg.svd(pts - pts.mean(0))[2][0]
                d = np.array([vx, vy])
                u = d if d @ u > 0 else -d
                n = np.array([-u[1], u[0]])
        else:
            misses += 1
        p = q
        walked += step
    return np.array(found) if len(found) >= 5 else None


def _intersect(a: np.ndarray, b: np.ndarray) -> np.ndarray | None:
    """Intersection of two lines, each fitted through image points."""
    def fit(pts):
        c = pts.mean(0)
        d = np.linalg.svd(pts - c)[2][0]
        return c, d
    (c1, d1), (c2, d2) = fit(a), fit(b)
    M = np.array([d1, -d2]).T
    if abs(np.linalg.det(M)) < 1e-6:
        return None
    t = np.linalg.solve(M, c2 - c1)
    return c1 + t[0] * d1


def _complete_corner(blur, g: Geometry, corners: np.ndarray, missing: int, cell: float):
    """Replace a guessed corner by the crossing of two solid lines next to it.

    Returns (page points, image points) for a homography, or None.
    """
    first_col = X0 + 0.5
    last_col = X0 + 1 + (g.nbx - 1) * (BW + G) - 1 + 0.5     # solid column of the last inner separator
    first_row = Y0 + 0.5
    last_row = Y0 + 1 + (g.nby - 1) * (BH + G) - 1 + 0.5
    left = missing in (0, 3)
    top = missing in (0, 1)
    if (not left and g.nbx < 2) or (not top and g.nby < 2):
        return None
    xc = first_col if left else last_col
    yr = first_row if top else last_row
    cc = g.corner_centers()
    keep = [i for i in range(4) if i != missing]
    H0 = cv2.getPerspectiveTransform(cc.astype(np.float32), corners.astype(np.float32))
    # horizontal line: start at the end far from the missing corner
    x_far = (X0 + g.Wd - 2) if left else (X0 + 3)
    y_far = (Y0 + g.Hd - 2) if top else (Y0 + 3)
    hs = np.array(_project(H0, np.array(x_far), np.array(yr)), float)
    he = np.array(_project(H0, np.array(xc), np.array(yr)), float)
    vs = np.array(_project(H0, np.array(xc), np.array(y_far)), float)
    ve = np.array(_project(H0, np.array(xc), np.array(yr)), float)
    hl = _track_line(blur, hs, he, cell)
    vl = _track_line(blur, vs, ve, cell)
    if hl is None or vl is None:
        return None
    p = _intersect(hl, vl)
    if p is None:
        return None
    src = np.vstack([cc[keep], [[xc, yr]]]).astype(np.float32)
    dst = np.vstack([corners[keep], [p]]).astype(np.float32)
    return src, dst


# ------------------------------------------------------------------ refinement

def _line_offsets(norm, H, corr, pts_x, pts_y, along_x: bool, window: float, step: float = 0.1, center: float = 0.0):
    """For points on a solid line, find the perpendicular offset (in cells) where it is darkest."""
    d = center + np.arange(-window, window + 1e-9, step)
    seg = np.linspace(-6, 6, 13)                       # sample a short stretch of the line
    if along_x:
        X = pts_x[:, None, None] + seg[None, None, :]
        Y = pts_y[:, None, None] + d[None, :, None] + 0 * seg
    else:
        X = pts_x[:, None, None] + d[None, :, None] + 0 * seg
        Y = pts_y[:, None, None] + seg[None, None, :]
    X = np.broadcast_to(X, (len(pts_x), len(d), len(seg)))
    Y = np.broadcast_to(Y, X.shape)
    cx, cy = corr(X, Y)
    ix, iy = _project(H, cx, cy)
    v = _sample(norm, ix, iy)
    with np.errstate(all="ignore"), warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)
        dark = np.nanmean(1 - v, axis=2)                # darker = higher
        med = np.nanmedian(dark, axis=1)
    dk = np.nan_to_num(dark, nan=-1)
    top = dk.max(axis=1, keepdims=True)
    near = dk >= top - 0.03                         # the plateau of the line: take its middle
    # keep only the plateau run that contains the maximum
    best_i = dk.argmax(axis=1)
    off = np.empty(len(dk))
    for i in range(len(dk)):
        j0 = j1 = best_i[i]
        while j0 > 0 and near[i, j0 - 1]:
            j0 -= 1
        while j1 < dk.shape[1] - 1 and near[i, j1 + 1]:
            j1 += 1
        off[i] = 0.5 * (d[j0] + d[j1])
    strength = np.nan_to_num(top[:, 0] - med, nan=0.0)
    return off, strength


def _consistent(off: np.ndarray, nlines: int, per_line: int, tol: float = 1.0) -> np.ndarray:
    """Reject offsets that disagree with their neighbors along the same line (a stain, a hole)."""
    o = off.reshape(nlines, per_line)
    ok = np.zeros_like(o, dtype=bool)
    for i in range(nlines):
        for j in range(per_line):
            nb = o[i, max(0, j - 2):j + 3]
            ok[i, j] = abs(o[i, j] - np.median(nb)) <= tol
    return ok.ravel()


def _build_correction(norm, cand: Candidate):
    g = Geometry(cand.nbx, cand.nby)
    H = cand.H
    identity = lambda x, y: (x, y)

    # horizontal solid lines: outer top and the solid line of every inner separator
    hrows = [Y0] + [Y0 + 1 + by * (BH + G) - 1 for by in range(1, g.nby)]
    vcols = [X0] + [X0 + 1 + bx * (BW + G) - 1 for bx in range(1, g.nbx)]
    hx = np.arange(X0 + 1 + 7, X0 + 1 + g.Wd - 6, 7, dtype=float)
    vy = np.arange(Y0 + 1 + 7, Y0 + 1 + g.Hd - 6, 7, dtype=float)

    cell_px = np.linalg.norm(cand.corners[1] - cand.corners[0]) / (g.Wd + X0 + 1)
    norm = cv2.GaussianBlur(norm, (0, 0), max(0.5, cell_px / 4))

    def measure_lines(corr, lines, along_pts, horizontal, window, step, sequential):
        pts, offs = [], []
        prev = 0.0
        for ln in lines:
            if horizontal:
                p = np.array([(x, ln + 0.5) for x in along_pts])
            else:
                p = np.array([(ln + 0.5, y) for y in along_pts])
            o, st = _line_offsets(norm, H, corr, p[:, 0], p[:, 1], horizontal, window, step,
                                  center=prev if sequential else 0.0)
            ok = (st > 0.15) & _consistent(o, 1, len(o))
            if ok.sum() >= max(2, len(o) // 3):
                if sequential:
                    prev = float(np.median(o[ok]))      # the next line starts from this drift
                pts.append(p[ok]); offs.append(o[ok])
        if not pts:
            return np.zeros((0, 2)), np.zeros(0)
        return np.vstack(pts), np.concatenate(offs)

    def measure(corr, window, step, sequential=False):
        hp, dy = measure_lines(corr, hrows, hx, True, window, step, sequential)
        vp, dx = measure_lines(corr, vcols, vy, False, window, step, sequential)
        return hp, dy, vp, dx

    gy, gx = np.mgrid[0:g.H + 1, 0:g.W + 1].astype(float)
    grid = np.stack([gx.ravel(), gy.ravel()], 1)

    def field(pts, vals):
        if len(pts) < 3 or np.ptp(pts[:, 0]) < 1e-6 or np.ptp(pts[:, 1]) < 1e-6:
            # all points on one line (a single ruler): use the nearest value
            return griddata(pts, vals, grid, method="nearest").reshape(gx.shape) if len(pts) else np.zeros(gx.shape)
        f = griddata(pts, vals, grid, method="linear")
        miss = np.isnan(f)
        if miss.any():
            f[miss] = griddata(pts, vals, grid[miss], method="nearest")
        return f.reshape(gx.shape)

    def separable(pts, vals, across_y: bool, anchors: list[float]):
        """Offsets measured on lines: interpolate along each line, then between the lines.
        across_y=True: lines are rows (values = dy); False: lines are columns (values = dx)."""
        if len(pts) == 0:
            return np.zeros(gx.shape)
        line_key = pts[:, 1] if across_y else pts[:, 0]
        along = pts[:, 0] if across_y else pts[:, 1]
        grid_along = gx[0] if across_y else gy[:, 0]
        keys = np.unique(np.round(line_key, 3))
        prof = []
        for k in keys:
            m = np.abs(line_key - k) < 1e-3
            o = np.argsort(along[m])
            prof.append(np.interp(grid_along, along[m][o], vals[m][o]))
        keys = list(keys) + anchors
        prof += [np.zeros_like(grid_along)] * len(anchors)
        o = np.argsort(keys)
        keys, prof = np.array(keys)[o], np.array(prof)[o]
        grid_across = gy[:, 0] if across_y else gx[0]
        out = np.empty((len(grid_across), len(grid_along)))
        for j in range(len(grid_along)):
            out[:, j] = np.interp(grid_across, keys, prof[:, j])
        return out if across_y else out.T

    def make(hp, dy, vp, dx, base, swap=False):
        # hp/dy: points where the vertical (y) offset is known; vp/dx: where the x offset is known
        cc = g.corner_centers()
        if swap:                                   # rulers: dense points, plain 2-D interpolation
            fy = field(hp, dy)
            fx = field(vp, dx)
        else:                                      # solid lines: along each line, then between lines;
            # the corner squares (where the homography is exact) anchor the far edges
            fy = separable(hp, dy, True, [float(cc[0, 1]), float(cc[2, 1])])
            fx = separable(vp, dx, False, [float(cc[0, 0]), float(cc[1, 0])])
        # fold the previous correction in, so the result is one dense map
        bx, by = base(gx, gy)
        tx, ty = bx + fx, by + fy

        def corr(x, y):
            coords = np.stack([np.ravel(y), np.ravel(x)])
            ox = map_coordinates(tx, coords, order=1, mode="nearest").reshape(np.shape(x))
            oy = map_coordinates(ty, coords, order=1, mode="nearest").reshape(np.shape(y))
            # outside the grid, continue linearly
            return ox + (x - np.clip(x, 0, g.W)), oy + (y - np.clip(y, 0, g.H))
        return corr

    def rulers(corr):
        """Per-cell drift from the dot rulers: each ruler alternates black and white, so the
        phase of its pattern tells how far every cell has moved along the ruler."""
        step = 0.25
        out_y, out_x = [], []          # (points, offsets) along vertical / horizontal rulers
        vr = [(X0 - 1, Y0, Y0 + g.Hd + 1, Y0)] + \
             [(X0 + 1 + bx * (BW + G) - G, Y0 + 1, Y0 + 1 + g.Hd, Y0 + 1) for bx in range(1, g.nbx)]
        hr = [(Y0 - 1, X0, X0 + g.Wd + 1, X0)] + \
             [(Y0 + 1 + by * (BH + G) - G, X0 + 1, X0 + 1 + g.Wd, X0 + 1) for by in range(1, g.nby)]
        for vertical, specs, sink in ((True, vr, out_y), (False, hr, out_x)):
            for fixed, a0, a1, dark0 in specs:
                t = np.arange(a0, a1, step) + step / 2
                fx = np.full_like(t, fixed + 0.5)
                X, Y = (fx, t) if vertical else (t, fx)
                cx, cy = corr(X, Y)
                v = _sample(norm, *_project(H, cx, cy))
                prof = 1 - np.nan_to_num(v, nan=np.nanmean(v) if np.isfinite(v).any() else 0.5)
                prof = prof - np.convolve(prof, np.ones(8) / 8, mode="same")
                ph = np.exp(-1j * np.pi * (t - (dark0 + 0.5)))
                z = np.convolve(prof * ph, np.ones(17), mode="same")       # +-2 cells window
                amp = np.abs(z) / np.convolve(np.abs(prof), np.ones(17), mode="same").clip(1e-6)
                delta = -np.angle(z) / np.pi                                # cells, in (-1, 1]
                centers = np.arange(a0 + 3, a1 - 3) + 0.5        # skip the ends: the window is cut there
                idx = np.clip(((centers - a0) / step).astype(int), 0, len(t) - 1)
                good = amp[idx] > 0.35
                pts = np.stack([np.full(good.sum(), fixed + 0.5), centers[good]], 1) if vertical \
                    else np.stack([centers[good], np.full(good.sum(), fixed + 0.5)], 1)
                sink.append((pts, delta[idx][good]))
        cat = lambda L: (np.vstack([p for p, _ in L]) if L else np.zeros((0, 2)),
                         np.concatenate([d for _, d in L]) if L else np.zeros(0))
        (py, dyy), (px, dxx) = cat(out_y), cat(out_x)
        return py, dyy, px, dxx

    # pass 1: wide window (up to almost half a block), pass 2: fine
    hp, dy, vp, dx = measure(identity, min(BW, BH) * 0.45, 0.25, sequential=True)
    corr1 = make(hp, dy, vp, dx, identity)
    hp2, dy2, vp2, dx2 = measure(corr1, 1.5, 0.05)
    corr2 = make(hp2, dy2, vp2, dx2, corr1)
    # pass 3: rulers, cell by cell (fall back to pass 2 where a ruler can't be read)
    ry, rdy, rx, rdx = rulers(corr2)
    if len(rdy) < 20 or len(rdx) < 20:
        return corr2
    return make(ry, rdy, rx, rdx, corr2, swap=True)


# ------------------------------------------------------------------ main entry

COLORED_TRUST = 0.3                                     # confidence factor for colored cells


def _local_level(c: np.ndarray, mask: np.ndarray, tile: int = 32, pct: float = 10) -> np.ndarray:
    """A smooth local level of c over the cells in mask: per tile of cells a low percentile,
    so a stain covering most of a tile doesn't raise it; tiles without enough cells take the median."""
    H, W = c.shape
    ty, tx = -(-H // tile), -(-W // tile)
    level = np.full((ty, tx), np.nan, np.float32)
    for i in range(ty):
        for j in range(tx):
            sl = (slice(i * tile, (i + 1) * tile), slice(j * tile, (j + 1) * tile))
            vals = c[sl][mask[sl]]
            if vals.size >= 20:
                level[i, j] = np.percentile(vals, pct)
    if np.isnan(level).all():
        return np.zeros_like(c)
    level = np.where(np.isnan(level), np.nanmedian(level), level).astype(np.float32)
    level = cv2.blur(level, (3, 3), borderType=cv2.BORDER_REPLICATE)
    return cv2.resize(level, (tx * tile, ty * tile), interpolation=cv2.INTER_LINEAR)[:H, :W]


def read_cells(norm: np.ndarray, cand: Candidate, refine: bool = True,
               chroma: np.ndarray | None = None) -> tuple[np.ndarray, np.ndarray]:
    g = Geometry(cand.nbx, cand.nby)
    yy, xx = np.mgrid[0:g.H, 0:g.W].astype(float)
    x, y = xx + 0.5, yy + 0.5
    if refine:
        corr = _build_correction(norm, cand)
        x, y = corr(x, y)
    ix, iy = _project(cand.H, x, y)
    cell_px = np.linalg.norm(cand.corners[1] - cand.corners[0]) / (g.Wd + X0 + 1)
    blur = cv2.GaussianBlur(norm, (0, 0), max(0.5, cell_px / 4))
    v = _sample(blur, ix, iy)
    inside = np.isfinite(v)
    vals = v[inside]
    thr = 0.5 * (np.percentile(vals, 5) + np.percentile(vals, 95))
    for _ in range(20):                                  # isodata: midpoint of the two class means
        dark, light = vals[vals < thr], vals[vals >= thr]
        if not len(dark) or not len(light):
            break
        new = 0.5 * (dark.mean() + light.mean())
        if abs(new - thr) < 1e-4:
            break
        thr = new
    cells = np.full(v.shape, 2, np.uint8)
    cells[inside] = (v[inside] < thr).astype(np.uint8)
    half = 0.5 * ((light.mean() - dark.mean()) if len(dark) and len(light) else 1.0)
    conf = np.clip(np.abs(np.nan_to_num(v, nan=thr) - thr) / max(half, 1e-3), 0, 1).astype(np.float32)
    conf[~inside] = 0
    # data never looks uniform over 5 x 5 cells: a flat area is a hole, a patch or a missing piece
    data = np.zeros(v.shape, bool)
    data[Y0 + 1:Y0 + 1 + g.Hd, X0 + 1:X0 + 1 + g.Wd] = True
    # data cells alternate between ink and paper; a hole, a patch or a torn-off piece doesn't.
    # Low contrast over 5 x 5 cells (in the gray values, not just the black/white reading) = flat.
    vv = np.where(data, np.nan_to_num(v, nan=thr), np.nan).astype(np.float32)
    fill = np.where(np.isnan(vv), np.nanmean(vv[data]) if data.any() else thr, vv).astype(np.float32)
    mean = cv2.blur(fill, (5, 5), borderType=cv2.BORDER_REFLECT)
    sq = cv2.blur(fill * fill, (5, 5), borderType=cv2.BORDER_REFLECT)
    std = np.sqrt(np.clip(sq - mean * mean, 0, None))
    contrast = (light.mean() - dark.mean()) if len(dark) and len(light) else 1.0
    flat = (std < 0.18 * contrast) & data
    flat = cv2.dilate(flat.astype(np.uint8), np.ones((5, 5), np.uint8)).astype(bool)   # the whole window
    cells[flat & data] = 2
    conf[flat & data] = 0
    if chroma is not None:
        # colored cells (pen, marker, coffee) are likely damage, not data
        c = _sample(cv2.GaussianBlur(chroma, (0, 0), max(0.5, cell_px / 3)), ix, iy)
        cd = c[data & np.isfinite(c)]
        if cd.size:
            med = float(np.median(cd))
            mad = float(np.median(np.abs(cd - med)))
            t = np.full(c.shape, max(0.035, med + 3.5 * mad), np.float32)
            # under uneven light the black toner itself can look tinted in part of the photo:
            # there, raise the bar for dark cells in proportion to how tinted the toner is around them
            dark = data & (cells == 1) & np.isfinite(c)
            if dark.sum() >= 100:
                level = _local_level(c, dark)
                ref = max(float(np.percentile(c[dark], 10)), 1e-3)
                t[dark] *= np.maximum(1, level[dark] / ref)
            colored = (np.isfinite(c) & (c > t)).astype(np.uint8)
            # a pen stroke or a stain is a connected area; single colored cells are JPEG noise
            n, lab, stats, _ = cv2.connectedComponentsWithStats(colored, connectivity=8)
            colored = np.isin(lab, np.nonzero(stats[:, cv2.CC_STAT_AREA] >= 6)[0][1:]) if n > 1 else colored.astype(bool)
            # the edge of a stroke is only partly colored but just as damaged
            colored = cv2.dilate(colored.astype(np.uint8), np.ones((5, 5), np.uint8)).astype(bool) & data
            # trust them less rather than throw them away: under a see-through stain like coffee
            # the dots are still readable, and under opaque marker the soft decoding and the
            # retry search correct them (a fully covered area is already erased as flat)
            if colored.sum() < 0.4 * data.sum():          # a page printed in color: ignore
                conf[colored] *= COLORED_TRUST
    return cells, conf


def _ncw(cand: Candidate) -> int:
    from .format import layout
    return layout(cand.nbx, cand.nby).ncw


def decode_image(image, refine: bool = True, tries: int = 6) -> DecodeResult:
    """Decode a DuoScript page from an image path or array (scan, photo, PNG, PCX)."""
    gray = _load_gray(image)
    rgb = _load_color(image)
    # like the web reader: very large photos are read at MAX_SIDE pixels; it's plenty for an
    # A4 page and keeps both readers looking at the same image
    s = MAX_SIDE / max(gray.shape)
    if s < 1:
        size = (round(gray.shape[1] * s), round(gray.shape[0] * s))
        gray = cv2.resize(gray, size, interpolation=cv2.INTER_AREA)
        if rgb is not None:
            rgb = cv2.resize(rgb, size, interpolation=cv2.INTER_AREA)
    # extend the edges, so corner squares near the edge of a tight crop can still be found
    pad = max(16, min(gray.shape) // 10)
    gray = cv2.copyMakeBorder(gray, pad, pad, pad, pad, cv2.BORDER_REPLICATE)
    chroma = None
    if rgb is not None and rgb.shape[0] + 2 * pad == gray.shape[0] and rgb.shape[1] + 2 * pad == gray.shape[1]:
        chroma = _chroma(cv2.copyMakeBorder(rgb, pad, pad, pad, pad, cv2.BORDER_REPLICATE))
    errors = []
    for frac in (20, 3):
        norm = _normalize(gray, frac)
        # look for the corner squares on a smaller copy: it smooths away the toner texture
        # inside a printed square, whatever the resolution of the photo
        sc = min(1.0, DETECT_SIDE / max(norm.shape))
        small = cv2.resize(norm, None, fx=sc, fy=sc, interpolation=cv2.INTER_AREA) if sc < 1 else norm
        t = cv2.threshold((np.clip(small, 0, 1) * 255).astype(np.uint8), 0, 255,
                          cv2.THRESH_BINARY_INV + cv2.THRESH_OTSU)[1]
        try:
            centers, cell = _find_corner_squares(t > 0, int(pad * sc))
            centers, cell = (centers + 0.5) / sc - 0.5, cell / sc
            quad, missing = _order_quad(centers)
        except DuoScriptError as e:
            errors.append(str(e))
            continue
        for cand in _candidates(norm, quad, cell, missing)[:tries]:
            for ref in ((True, False) if refine else (False,)):
                try:
                    cells, conf = read_cells(norm, cand, ref, chroma)
                    res = decode_cells(cells, cand.nbx, cand.nby, conf)
                    # random bits are always within one bit of a Hamming codeword, so a wrong
                    # grid shows up as most codewords needing a correction
                    if res.corrected > 0.4 * _ncw(cand):
                        raise DuoScriptError("too many corrections – wrong grid?")
                    return res
                except DuoScriptError as e:
                    errors.append(f"{cand.nbx}x{cand.nby} score {cand.score:.2f}: {e}")
    raise DuoScriptError("could not decode: " + "; ".join(errors[:4]))

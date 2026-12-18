"""DuoScript format: Hamming(7,4), page geometry and slot layout.

Everything here is pure arithmetic and must stay byte-compatible with the
C version in ``retro/duoscript.c``. See ``docs/SPEC.md``.
"""
from __future__ import annotations

from dataclasses import dataclass
from functools import lru_cache

import numpy as np

BW = 28        # block width in cells
BH = 40        # block height in cells
F = 12         # corner square size in cells
G = 2          # separator width in cells: ruler + solid line
X0 = F + 1     # column of the solid left line
Y0 = F + 1     # row of the solid top line
SEED = 1992    # seed of the codeword shuffle


# ---------------------------------------------------------------- Hamming(7,4)

def hamming_encode(n: int) -> list[int]:
    """Nibble -> 7 bits [p1, p2, d1, p3, d2, d3, d4], d1 = most significant bit."""
    d1, d2, d3, d4 = (n >> 3) & 1, (n >> 2) & 1, (n >> 1) & 1, n & 1
    return [d1 ^ d2 ^ d4, d1 ^ d3 ^ d4, d1, d2 ^ d3 ^ d4, d2, d3, d4]


CODEWORDS = np.array([hamming_encode(n) for n in range(16)], dtype=np.uint8)


def hamming_decode(bits: np.ndarray, erased: np.ndarray | None = None) -> tuple[np.ndarray, np.ndarray]:
    """Decode an (n, 7) bit array to nibbles by nearest codeword.

    Erased bits are ignored. Returns (nibbles, distance) where distance is the
    number of readable bits that disagree with the chosen codeword.
    """
    bits = np.asarray(bits, dtype=np.uint8)
    if erased is None:
        erased = np.zeros_like(bits, dtype=bool)
    diff = (CODEWORDS[None, :, :] != bits[:, None, :]) & ~erased[:, None, :]
    dist = diff.sum(axis=2)
    best = dist.argmin(axis=1)
    bestd = dist[np.arange(len(best)), best]
    ties = (dist == bestd[:, None]).sum(axis=1) > 1
    return best.astype(np.uint8), np.where(ties, 99, bestd)   # 99 = ambiguous


def hamming_decode_soft(bits: np.ndarray, conf: np.ndarray, margin: float = 0.0) -> tuple[np.ndarray, np.ndarray]:
    """Soft decoding: every bit counts with its confidence (0 = unknown, 1 = certain).

    Returns (nibbles, cost) where cost is the summed confidence of the bits that
    disagree with the chosen codeword; 99 marks a codeword whose best and second-best
    candidates are too close to tell apart.
    """
    bits = np.asarray(bits, dtype=np.uint8)
    cost = ((CODEWORDS[None, :, :] != bits[:, None, :]) * conf[:, None, :]).sum(axis=2)
    order = np.argsort(cost, axis=1)
    best, second = order[:, 0], order[:, 1]
    c1 = cost[np.arange(len(best)), best]
    c2 = cost[np.arange(len(best)), second]
    return best.astype(np.uint8), np.where(c2 - c1 < margin, 99.0, c1)


# ---------------------------------------------------------------- geometry

@dataclass(frozen=True)
class Geometry:
    nbx: int
    nby: int

    @property
    def Wc(self) -> int:            # logical data width in cells
        return self.nbx * BW

    @property
    def Hc(self) -> int:            # logical data height in cells
        return self.nby * BH

    @property
    def Wd(self) -> int:            # displayed data width incl. separators
        return self.nbx * BW + (self.nbx - 1) * G

    @property
    def Hd(self) -> int:
        return self.nby * BH + (self.nby - 1) * G

    @property
    def W(self) -> int:             # whole page in cells
        return X0 + 1 + self.Wd + F

    @property
    def H(self) -> int:
        return Y0 + 1 + self.Hd + F

    def to_page(self, y: np.ndarray, x: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        """Logical data cell -> page cell."""
        py = Y0 + 1 + (y // BH) * (BH + G) + y % BH
        px = X0 + 1 + (x // BW) * (BW + G) + x % BW
        return py, px

    def corner_centers(self) -> np.ndarray:
        """Centers of the four corner squares in page cells, as (x, y): TL, TR, BR, BL."""
        c = F / 2
        left, top = X0 - F + c, Y0 - F + c
        right, bottom = X0 + 1 + self.Wd + c, Y0 + 1 + self.Hd + c
        return np.array([[left, top], [right, top], [right, bottom], [left, bottom]], dtype=np.float64)


# ---------------------------------------------------------------- slot layout

@dataclass(frozen=True)
class Layout:
    geometry: Geometry
    ncw: int
    pos: np.ndarray          # (ncw, 7, 2) logical (row, col) of every codeword bit


@lru_cache(maxsize=64)
def layout(nbx: int, nby: int) -> Layout:
    """Spread every codeword over the four quadrants (2, 2, 2 and 1 bits)."""
    g = Geometry(nbx, nby)
    Hc, Wc = g.Hc, g.Wc
    hy, hx = Hc // 2, Wc // 2
    quads = []
    for qy, qx in ((0, 0), (0, 1), (1, 0), (1, 1)):            # TL, TR, BL, BR
        ys = range(hy if qy else 0, Hc if qy else hy)
        xs = range(hx if qx else 0, Wc if qx else hx)
        if len(ys) >= len(xs):
            q = [(y, x) for y in ys for x in xs]               # row-major
        else:
            q = [(y, x) for x in xs for y in ys]               # column-major
        quads.append(q)
    half = min(len(q) for q in quads) // 2
    A, B = [], []
    for i, q in enumerate(quads):
        k = (i * half + 3) // 4                                # roll left by ceil(i*half/4)
        A.append([q[(t + k) % half] for t in range(half)])
        B.append([q[half + (t + k) % half] for t in range(half)])
    ncw = (8 * half) // 7 // 4 * 4
    pos = np.zeros((ncw, 7, 2), dtype=np.int32)
    pa, pb = [0] * 4, [0] * 4
    for j in range(ncw):
        for b in (0, 2, 4):
            q = (j + b // 2) % 4
            # alternate which half gets the even bit, so no bit pattern favors one half
            e, o = (b, b + 1) if j % 2 == 0 else (b + 1, b)
            pos[j, e] = A[q][pa[q]]; pa[q] += 1
            pos[j, o] = B[q][pb[q]]; pb[q] += 1
        q = (j + 3) % 4
        if pa[q] <= pb[q]:
            pos[j, 6] = A[q][pa[q]]; pa[q] += 1
        else:
            pos[j, 6] = B[q][pb[q]]; pb[q] += 1
    return Layout(g, ncw, pos)


@lru_cache(maxsize=64)
def permutation(n: int, seed: int = SEED) -> np.ndarray:
    """Fisher-Yates shuffle driven by Borland C++'s rand(). Data nibble i goes to slot p[i]."""
    p = list(range(n))
    s = seed
    for i in range(n - 1, 0, -1):
        s = (s * 22695477 + 1) & 0xFFFFFFFF
        r = (s >> 16) & 0x7FFF
        j = r % (i + 1)
        p[i], p[j] = p[j], p[i]
    return np.array(p, dtype=np.int64)


HEADER = 2      # length of the compressed data, big-endian
TRAILER = 2     # CRC-16/CCITT of the original data, big-endian


def crc16(data: bytes) -> int:
    """CRC-16/CCITT-FALSE (polynomial 0x1021, start 0xFFFF), as XMODEM-era software used."""
    import binascii
    return binascii.crc_hqx(data, 0xFFFF)


def capacity(nbx: int, nby: int) -> int:
    """Bytes of compressed data a code of this size holds (after header and checksum)."""
    return layout(nbx, nby).ncw // 2 - HEADER - TRAILER

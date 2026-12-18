"""Encode bytes into a DuoScript page and decode a page back.

A page is a 2-D uint8 array of cells: 1 = black, 0 = white. For decoding,
cells may also be 2 = erased (unreadable).
"""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np

from . import lzw
from .format import (BH, BW, F, G, X0, Y0, CODEWORDS, Geometry, capacity, crc16, hamming_decode,
                     hamming_decode_soft, layout, permutation)

MAX_BLOCKS = 8          # 8 x 8 blocks fill an A4 page at 300 dpi


class DuoScriptError(Exception):
    pass


def payload_nibbles(data: bytes, ncw: int) -> np.ndarray:
    comp = lzw.compress(data)
    if len(comp) > 0xFFFF:
        raise DuoScriptError("data too long for the 2-byte length header")
    raw = len(comp).to_bytes(2, "big") + comp + crc16(data).to_bytes(2, "big")
    if 2 * len(raw) > ncw:
        raise DuoScriptError(f"data needs {len(raw)} bytes, this code holds {ncw // 2}")
    nib = []
    for b in raw:
        nib += [b >> 4, b & 15]
    while len(nib) + 2 <= ncw:            # pad with spaces (char 32)
        nib += [2, 0]
    while len(nib) < ncw:
        nib.append(0)
    return np.array(nib, dtype=np.uint8)


def choose_size(data: bytes) -> tuple[int, int]:
    """Smallest page-shaped code that holds the data: as many rows of blocks as columns, or one more.
    Blocks are 1:1.4, so these keep roughly the proportions of a page instead of long strips.
    Any other shape can still be chosen explicitly."""
    need = len(lzw.compress(data))      # capacity() already accounts for header and checksum
    sizes = sorted(((nx, ny) for nx in range(1, MAX_BLOCKS + 1) for ny in (nx, nx + 1) if ny <= MAX_BLOCKS),
                   key=lambda s: s[0] * s[1])
    for nx, ny in sizes:
        if capacity(nx, ny) >= need:
            return nx, ny
    raise DuoScriptError(f"{need} compressed bytes don't fit on one A4 page (max {capacity(8, 8)})")


def encode(data: bytes, nbx: int | None = None, nby: int | None = None) -> np.ndarray:
    """Return the page as cells (1 = black)."""
    if nbx is None or nby is None:
        nbx, nby = choose_size(data)
    L = layout(nbx, nby)
    g = L.geometry
    nib = payload_nibbles(data, L.ncw)
    perm = permutation(L.ncw)
    slot = np.zeros(L.ncw, dtype=np.uint8)
    slot[perm] = nib

    page = np.zeros((g.H, g.W), dtype=np.uint8)
    py, px = g.to_page(L.pos[:, :, 0], L.pos[:, :, 1])
    page[py, px] = CODEWORDS[slot]

    xs, ys = np.arange(g.Wd), np.arange(g.Hd)
    for by in range(1, nby):                                  # inner separators
        r = Y0 + 1 + by * (BH + G) - G
        page[r, X0 + 1:X0 + 1 + g.Wd] = (xs + 1) % 2
        page[r + 1, X0 + 1:X0 + 1 + g.Wd] = 1
    for bx in range(1, nbx):
        c = X0 + 1 + bx * (BW + G) - G
        page[Y0 + 1:Y0 + 1 + g.Hd, c] = (ys + 1) % 2
        page[Y0 + 1:Y0 + 1 + g.Hd, c + 1] = 1
    page[Y0, X0:X0 + g.Wd + 1] = 1                            # outer top and left
    page[Y0 - 1, X0:X0 + g.Wd + 1] = (np.arange(g.Wd + 1) + 1) % 2
    page[Y0:Y0 + g.Hd + 1, X0] = 1
    page[Y0:Y0 + g.Hd + 1, X0 - 1] = (np.arange(g.Hd + 1) + 1) % 2
    R, C = Y0 + 1 + g.Hd, X0 + 1 + g.Wd
    for r0, c0 in ((Y0 - F, X0 - F), (Y0 - F, C), (R, X0 - F), (R, C)):
        page[r0:r0 + F, c0:c0 + F] = 1
    return page


@dataclass
class DecodeResult:
    data: bytes
    nbx: int
    nby: int
    corrected: int          # codewords that needed correction
    block_quality: np.ndarray   # (nby, nbx) share of clean codeword bits per block
    searched: int = 0       # attempts the retry search needed (0 = decoded directly)


# Attempts of the retry search; each must pass LZW, the padding check and CRC-16. A 16-bit
# checksum lets about one random candidate in 65,536 through, so a result found by searching
# carries a small risk of being wrong (about 1 in 1,000 pages at the damage limit in tests).
MAX_TRIES = 256


def _search(slot, costs, perm, ncw, attempt, first):
    """Retry the least certain decisions, guided by the length header and the padding.

    Every slot gets up to three alternative codewords that came close. The header is tried
    first (it decides where the text ends); then the least certain codewords inside the text
    are changed in order of how little each change costs, until LZW, padding and CRC agree.
    """
    import heapq
    import itertools
    order = np.argsort(costs, axis=1, kind="stable")
    best = costs[np.arange(ncw), order[:, 0]]

    def options(j):
        opts = [(0.0, int(order[j, 0]))]
        for k in order[j, 1:4]:
            pen = float(costs[j, k] - best[j])
            if pen <= 1.25:
                opts.append((pen, int(k)))
        return opts

    def walk(slots_, base):
        """Assignments to slots_ in order of total penalty, skipping the all-best one."""
        opts = [options(j) for j in slots_]
        start = (0,) * len(slots_)
        heap, seen = [(0.0, start)], {start}
        while heap:
            pen, idx = heapq.heappop(heap)
            if idx != start:
                sl = base.copy()
                for j, o, i in zip(slots_, opts, idx):
                    sl[j] = o[i][1]
                yield sl
            for i in range(len(idx)):
                if idx[i] + 1 < len(opts[i]):
                    nxt = idx[:i] + (idx[i] + 1,) + idx[i + 1:]
                    if nxt not in seen:
                        seen.add(nxt)
                        heapq.heappush(heap, (pen - opts[i][idx[i]][0] + opts[i][idx[i] + 1][0], nxt))

    tries = 0
    hs = [int(j) for j in perm[:4]]
    headers = itertools.chain([slot], walk(hs, slot))
    for hdr in itertools.islice(headers, 16):
        nib = hdr[perm]
        clen = (int(nib[0]) << 12) | (int(nib[1]) << 8) | (int(nib[2]) << 4) | int(nib[3])
        used = 2 * (clen + 4)
        if used > ncw:
            continue
        pad = nib[used:used + 2 * ((ncw - used) // 2)].reshape(-1, 2)
        if len(pad) >= 8 and np.mean((pad[:, 0] == 2) & (pad[:, 1] == 0)) < 0.9:
            continue
        text = [int(j) for j in perm[4:used]]
        marg = [options(j)[1][0] if len(options(j)) > 1 else 9.0 for j in text]
        weak = [text[i] for i in np.argsort(marg, kind="stable")[:14] if marg[i] < 9.0]
        for sl in itertools.chain([hdr] if hdr is not slot else [], walk(weak, hdr)):
            tries += 1
            if tries > MAX_TRIES:
                raise first
            try:
                out, _ = attempt(sl)
                return out, tries
            except DuoScriptError:
                continue
    raise first


def decode_cells(cells: np.ndarray, nbx: int, nby: int, conf: np.ndarray | None = None) -> DecodeResult:
    """Decode a page given as cells (0 white, 1 black, 2 erased), aligned to the page grid.

    conf, if given, holds a confidence per cell (0..1) for soft decoding.
    """
    L = layout(nbx, nby)
    g = L.geometry
    if cells.shape != (g.H, g.W):
        raise DuoScriptError(f"expected {g.H}x{g.W} cells, got {cells.shape[0]}x{cells.shape[1]}")
    py, px = g.to_page(L.pos[:, :, 0], L.pos[:, :, 1])
    v = cells[py, px]
    erased = v == 2
    bits = np.where(erased, 0, v).astype(np.uint8)
    if conf is None:
        slot, dist = hamming_decode(bits, erased)
    else:
        c = np.where(erased, 0.0, conf[py, px])
        slot, cost = hamming_decode_soft(bits, c)
        dist = np.where(cost == 99, 99, (CODEWORDS[slot] != bits).astype(int).sum(1) * (cost > 0))

    # quality map: per block, the share of codeword bits that agree with the decoded codeword
    good = (CODEWORDS[slot] == bits) & ~erased
    q = np.zeros((nby, nbx)); n = np.zeros((nby, nbx))
    by, bx = L.pos[:, :, 0] // BH, L.pos[:, :, 1] // BW
    np.add.at(q, (by, bx), good)
    np.add.at(n, (by, bx), 1)

    perm = permutation(L.ncw)
    margin = None
    if conf is not None:
        # second-best codeword for every slot, and how close it came
        cc = np.where(erased, 0.0, conf[py, px])
        costs = ((CODEWORDS[None, :, :] != bits[:, None, :]) * cc[:, None, :]).sum(axis=2)
        order = np.argsort(costs, axis=1)
        second = order[:, 1].astype(np.uint8)
        margin = costs[np.arange(L.ncw), order[:, 1]] - costs[np.arange(L.ncw), order[:, 0]]

    def attempt(sl):
        nib = sl[perm]
        amb = dist[perm] == 99
        raw = bytes(((nib[0::2].astype(np.int32) << 4) | nib[1::2]).astype(np.uint8))
        clen = int.from_bytes(raw[:2], "big")
        if clen + 4 > len(raw) or amb[:4].any():
            raise DuoScriptError("bad length header – too much damage?")
        used = 2 * (clen + 4)
        if amb[:used].any() and margin is None:
            raise DuoScriptError(f"{int(amb[:used].sum())} codewords could not be resolved – too much damage")
        pad = nib[used:used + 2 * ((L.ncw - used) // 2)].reshape(-1, 2)
        if len(pad) >= 8 and np.mean((pad[:, 0] == 2) & (pad[:, 1] == 0)) < 0.9:
            raise DuoScriptError("padding is not intact – wrong grid or too much damage")
        try:
            out = lzw.decompress(raw[2:2 + clen], strict=True)
        except ValueError as e:
            raise DuoScriptError(str(e)) from e
        if crc16(out) != int.from_bytes(raw[2 + clen:4 + clen], "big"):
            raise DuoScriptError("checksum mismatch")
        return out, used

    searched = 0
    try:
        data, _ = attempt(slot)
    except DuoScriptError as first:
        if margin is None:
            raise
        data, searched = _search(slot, costs, perm, L.ncw, attempt, first)
    return DecodeResult(data, nbx, nby, int(((dist > 0) & (dist != 99)).sum()), q / np.maximum(n, 1), searched)

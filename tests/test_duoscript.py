from pathlib import Path

import cv2
import numpy as np
import pytest
from PIL import Image

from duoscript import capacity, choose_size, decode_cells, encode, lzw
from duoscript.format import BH, BW, CODEWORDS, G, X0, Y0, Geometry, hamming_decode, layout
from duoscript.render import to_image
from duoscript.scan import decode_image

DATA = Path(__file__).parent / "data"
TEXT = (Path(__file__).parents[1] / "examples" / "article.rtf").read_bytes()[:4000]
rng = np.random.default_rng(1992)


# ------------------------------------------------------------------ building blocks

def test_hamming_corrects_any_single_error():
    for n in range(16):
        for b in range(7):
            w = CODEWORDS[n].copy()
            w[b] ^= 1
            got, _ = hamming_decode(w[None, :])
            assert got[0] == n


def test_hamming_two_erasures():
    for n in range(16):
        er = np.zeros((1, 7), bool)
        er[0, [0, 5]] = True
        got, _ = hamming_decode(CODEWORDS[n][None, :], er)
        assert got[0] == n


@pytest.mark.parametrize("data", [b"", b"a", b"aaaaaaaaaaaaaaaaaaaa", bytes(range(256)) * 30, TEXT])
def test_lzw_round_trip(data):
    assert lzw.decompress(lzw.compress(data), strict=True) == data


def test_layout_spreads_codewords_over_quadrants():
    L = layout(8, 8)
    hy, hx = L.geometry.Hc // 2, L.geometry.Wc // 2
    q = (L.pos[:, :, 0] >= hy) * 2 + (L.pos[:, :, 1] >= hx)
    for j in range(0, L.ncw, 97):
        counts = sorted(np.bincount(q[j], minlength=4))
        assert counts == [1, 2, 2, 2]


def test_capacities():
    assert capacity(1, 1) == 76
    assert capacity(8, 8) == 5116


# ------------------------------------------------------------------ codec

@pytest.mark.parametrize("data", [b"", b"Hello", TEXT])
def test_round_trip(data):
    nbx, nby = choose_size(data)
    page = encode(data, nbx, nby)
    assert decode_cells(page, nbx, nby).data == data


def test_survives_each_quarter():
    page = encode(TEXT, 8, 8)
    g = Geometry(8, 8)
    hy = Y0 + 1 + 4 * (BH + G) - G
    hx = X0 + 1 + 4 * (BW + G) - G
    for ys, xs in [(slice(0, hy), slice(0, hx)), (slice(0, hy), slice(hx, None)),
                   (slice(hy, None), slice(0, hx)), (slice(hy, None), slice(hx, None))]:
        c = page.copy()
        c[ys, xs] = 2
        assert decode_cells(c, 8, 8).data == TEXT


def test_survives_coin_sized_hole():
    page = encode(TEXT, 8, 8)
    r = 29 / 0.677 / 2                                  # 29 mm at 0.677 mm per cell
    yy, xx = np.mgrid[0:page.shape[0], 0:page.shape[1]]
    for cy, cx in [(80, 80), (200, 130), (330, 240)]:
        c = page.copy()
        c[(yy - cy) ** 2 + (xx - cx) ** 2 < r * r] = 2
        assert decode_cells(c, 8, 8).data == TEXT


def test_compatible_with_c_version():
    """A page written by retro/duoscript.c decodes, and Python writes the same cells."""
    text = (DATA / "small.txt").read_bytes()
    img = np.array(Image.open(DATA / "c-small.pcx").convert("L"))
    cells = (img[16:-16:8, 16:-16:8] < 128).astype(np.uint8)   # 2 cells of margin
    assert (cells == encode(text, 1, 1)).all()
    assert decode_image(DATA / "c-small.pcx").data == text


def test_wrong_grid_is_rejected_not_misread():
    from duoscript.codec import DuoScriptError
    page = encode(TEXT, 8, 8)
    shifted = np.roll(page, 1, axis=1)
    with pytest.raises(DuoScriptError):
        decode_cells(shifted, 8, 8)


# ------------------------------------------------------------------ scans and photos

def _image(data, nbx, nby, cpx=4):
    return np.array(to_image(encode(data, nbx, nby), cpx, margin_cells=20).convert("L")).astype(np.float32)


def _photo(a, persp=0.08, rot=0, out=(1600, 2000)):
    if rot:
        a = np.rot90(a, rot).copy()
    h, w = a.shape
    W, H = out
    j = lambda: rng.uniform(-persp, persp)
    src = np.float32([[0, 0], [w, 0], [w, h], [0, h]])
    dst = np.float32([[W * (0.08 + j()), H * (0.06 + j())], [W * (0.92 + j()), H * (0.05 + j())],
                      [W * (0.95 + j()), H * (0.95 + j())], [W * (0.05 + j()), H * (0.93 + j())]])
    o = cv2.warpPerspective(a, cv2.getPerspectiveTransform(src, dst), (W, H), borderValue=120)
    o = cv2.GaussianBlur(o, (0, 0), 1.2)
    yy, xx = np.mgrid[0:H, 0:W]
    o = o * (0.6 + 0.4 * xx / W) + rng.normal(0, 6, o.shape)
    ok, b = cv2.imencode(".jpg", np.clip(o, 0, 255).astype(np.uint8), [cv2.IMWRITE_JPEG_QUALITY, 80])
    return cv2.imdecode(b, 0)


def _hand_scan(a, amp=0.04):
    h, w = a.shape
    y = np.arange(h * 1.05)
    src_y = np.clip((y / 1.05) * (1 + amp * np.sin(y / len(y) * 7)), 0, h - 1)
    mapy = np.repeat(src_y[:, None], w, 1).astype(np.float32)
    mapx = (np.arange(w)[None, :] + 0.01 * mapy).astype(np.float32)
    return cv2.remap(a, mapx, mapy, cv2.INTER_LINEAR, borderValue=255).astype(np.uint8)


@pytest.mark.parametrize("rot", [0, 1, 2])
def test_phone_photo_any_orientation(rot):
    out = (2000, 1600) if rot % 2 else (1600, 2000)
    assert decode_image(_photo(_image(TEXT, 6, 8), rot=rot, out=out)).data == TEXT


def test_uneven_hand_scan():
    assert decode_image(_hand_scan(_image(TEXT, 6, 8))).data == TEXT


def test_scan_with_quarter_torn_off():
    a = _image(TEXT, 8, 8)
    r_end = (20 + Y0 + 1 + 4 * (BH + G) - G) * 4
    c_end = (20 + X0 + 1 + 4 * (BW + G) - G) * 4
    a[:r_end, :c_end] = 40                              # dark scanner lid where the paper is missing
    a = cv2.GaussianBlur(a, (0, 0), 0.8) + rng.normal(0, 4, a.shape)
    assert decode_image(np.clip(a, 0, 255).astype(np.uint8)).data == TEXT


def test_single_block_photo():
    msg = "Matthias Guenther, Arnhem – DuoScript 1992".encode()
    assert decode_image(_photo(_image(msg, 1, 1, cpx=6), out=(700, 900))).data == msg

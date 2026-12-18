"""Command line: duoscript encode / decode / info."""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

from . import __version__
from .codec import DuoScriptError, choose_size, encode
from .format import capacity
from .render import save, size_mm


def _blocks(s: str) -> tuple[int, int]:
    try:
        x, y = s.lower().split("x")
        return int(x), int(y)
    except ValueError:
        raise argparse.ArgumentTypeError("use WxH, for example 8x8")


def cmd_encode(a: argparse.Namespace) -> int:
    data = sys.stdin.buffer.read() if a.input == "-" else Path(a.input).read_bytes()
    nbx, nby = a.blocks if a.blocks else choose_size(data)
    page = encode(data, nbx, nby)
    out = save(page, a.output, cell_px=a.cell)
    w, h = size_mm(page, a.cell)
    print(f"{len(data)} bytes -> {nbx}x{nby} blocks, {w:.0f} x {h:.0f} mm at {a.cell} dots per cell -> {out}")
    return 0


def cmd_decode(a: argparse.Namespace) -> int:
    from .scan import decode_image          # needs OpenCV; imported only when decoding
    res = decode_image(a.input)
    if a.output in (None, "-"):
        sys.stdout.buffer.write(res.data)
    else:
        Path(a.output).write_bytes(res.data)
    print(f"decoded {len(res.data)} bytes from {res.nbx}x{res.nby} blocks, "
          f"{res.corrected} codewords corrected", file=sys.stderr)
    if res.searched:
        print(f"note: the page was too damaged for a direct read; the text was found by trying "
              f"alternatives ({res.searched} attempts). It passed every check, but at this level of "
              f"damage there is a small chance it is still wrong – compare it with the original "
              f"if it matters.", file=sys.stderr)
    if a.quality:
        _quality_map(res.block_quality, a.quality)
    return 0


def _quality_map(q, path: str) -> None:
    import numpy as np
    from PIL import Image
    r = (255 * np.clip((1 - q) * 4, 0, 1)).astype(np.uint8)
    g = (255 * np.clip(q * 1.0, 0, 1)).astype(np.uint8)
    rgb = np.stack([r, g, np.zeros_like(r)], -1)
    Image.fromarray(rgb).resize((q.shape[1] * 40, q.shape[0] * 56), Image.NEAREST).save(path)


def cmd_info(a: argparse.Namespace) -> int:
    print("blocks   payload (compressed bytes)   size at 300 dpi")
    for nx, ny in [(1, 1), (2, 1), (2, 2), (3, 4), (4, 6), (6, 8), (8, 8)]:
        from .codec import encode as _e
        w, h = size_mm(_e(b"", nx, ny))
        print(f"{nx}x{ny:<6} {capacity(nx, ny):>8}                     {w:.0f} x {h:.0f} mm")
    return 0


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="duoscript", description="Store data on paper – DuoScript, reconstructed.")
    p.add_argument("--version", action="version", version=f"duoscript {__version__}")
    sub = p.add_subparsers(dest="cmd", required=True)

    e = sub.add_parser("encode", help="encode a file into a printable page")
    e.add_argument("input", help="file to encode, or - for stdin")
    e.add_argument("-o", "--output", required=True, help="output: .png, .pdf (A4) or .pcx")
    e.add_argument("-b", "--blocks", type=_blocks, help="code size in blocks, e.g. 8x8 (default: the smallest page-shaped code that fits)")
    e.add_argument("--cell", type=int, default=8, help="printer dots per cell at 300 dpi (default 8 = 0.68 mm)")
    e.set_defaults(func=cmd_encode)

    d = sub.add_parser("decode", help="decode a scan, photo or image of a page")
    d.add_argument("input", help="image: scan, phone photo, PNG, PCX, ...")
    d.add_argument("-o", "--output", help="output file (default: stdout)")
    d.add_argument("--quality", help="save a quality map of the blocks as PNG")
    d.set_defaults(func=cmd_decode)

    i = sub.add_parser("info", help="show sizes and capacities")
    i.set_defaults(func=cmd_info)

    a = p.parse_args(argv)
    try:
        return a.func(a)
    except DuoScriptError as ex:
        print(f"duoscript: {ex}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())

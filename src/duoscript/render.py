"""Turn a page of cells into printable images: PNG, PDF (on A4) or PCX."""
from __future__ import annotations

from pathlib import Path

import numpy as np
from PIL import Image

DPI = 300
CELL_PX = 8                     # 8 x 8 printer dots per cell = 0.68 mm at 300 dpi
A4_PX = (2480, 3508)            # A4 at 300 dpi


def to_image(page: np.ndarray, cell_px: int = CELL_PX, margin_cells: int = 0) -> Image.Image:
    """1-bit image, black cells black. Optional white margin around the code."""
    if margin_cells:
        page = np.pad(page, margin_cells)
    px = np.kron(page, np.ones((cell_px, cell_px), dtype=np.uint8))
    return Image.fromarray(np.where(px == 1, 0, 255).astype(np.uint8)).convert("1")


def save(page: np.ndarray, path: str | Path, cell_px: int = CELL_PX) -> Path:
    """Save as .png, .pdf (centered on an A4 page, true size) or .pcx."""
    path = Path(path)
    img = to_image(page, cell_px, margin_cells=2)
    ext = path.suffix.lower()
    if ext == ".pdf":
        sheet = Image.new("1", A4_PX, 1)
        if img.width > A4_PX[0] or img.height > A4_PX[1]:
            raise ValueError("code is larger than A4 at this cell size")
        sheet.paste(img, ((A4_PX[0] - img.width) // 2, (A4_PX[1] - img.height) // 2))
        sheet.save(path, resolution=DPI)
    elif ext in (".png", ".pcx", ".tif", ".tiff", ".bmp"):
        img.save(path, dpi=(DPI, DPI))
    else:
        raise ValueError(f"unsupported output format: {ext}")
    return path


def size_mm(page: np.ndarray, cell_px: int = CELL_PX) -> tuple[float, float]:
    h, w = page.shape
    mm = cell_px / DPI * 25.4
    return w * mm, h * mm

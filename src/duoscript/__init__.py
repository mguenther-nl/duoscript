"""DuoScript – store data on paper, readable after holes, stains and a lost quarter.

A reconstruction of a 1992 design. See README.md and docs/SPEC.md.
"""
from .codec import DecodeResult, DuoScriptError, choose_size, decode_cells, encode
from .format import capacity

__version__ = "1.0.0"


def decode_image(image):
    """Decode a scan, photo or image of a DuoScript page (requires OpenCV)."""
    from .scan import decode_image as _decode
    return _decode(image)


__all__ = ["encode", "decode_cells", "decode_image", "choose_size", "capacity",
           "DecodeResult", "DuoScriptError", "__version__"]

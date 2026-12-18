"""12-bit LZW as used by DuoScript.

Codes 0-255 are single bytes, 256 means END, new dictionary entries start at
257. Codes are at most 12 bits; once 4,096 codes exist the dictionary is
frozen. The width of the m-th code (m = 1, 2, ...) depends on m alone:
n = min(257 + m - 1, 4096) codes are defined and the width is
max(9, bit length of n - 1). Bits are packed most significant bit first.
"""
from __future__ import annotations

END = 256
FIRST = 257
LIMIT = 4096


def _width(m: int) -> int:
    n = min(FIRST + m - 1, LIMIT)
    return max(9, (n - 1).bit_length())


def compress(data: bytes) -> bytes:
    table = {bytes([i]): i for i in range(256)}
    nxt = FIRST
    codes: list[int] = []
    w = b""
    for ch in data:
        wc = w + bytes([ch])
        if wc in table:
            w = wc
            continue
        codes.append(table[w])
        if nxt < LIMIT:
            table[wc] = nxt
            nxt += 1
        w = bytes([ch])
    if w:
        codes.append(table[w])
    codes.append(END)

    out = bytearray()
    acc = nbits = 0
    for m, code in enumerate(codes, 1):
        width = _width(m)
        acc = (acc << width) | code
        nbits += width
        while nbits >= 8:
            nbits -= 8
            out.append((acc >> nbits) & 0xFF)
        acc &= (1 << nbits) - 1
    if nbits:
        out.append((acc << (8 - nbits)) & 0xFF)
    return bytes(out)


def decompress(data: bytes, strict: bool = False) -> bytes:
    """Decompress. With strict=True, the END code must sit in the last byte of data."""
    pos = 0
    m = 0

    def read() -> int:
        nonlocal pos, m
        if pos >= 8 * len(data):                    # no END code before the data ran out
            raise ValueError("LZW stream runs past its end – too much damage?")
        m += 1
        v = 0
        for _ in range(_width(m)):
            byte = data[pos >> 3] if (pos >> 3) < len(data) else 0
            v = (v << 1) | ((byte >> (7 - (pos & 7))) & 1)
            pos += 1
        return v

    table: list[bytes] = [bytes([i]) for i in range(256)] + [b""]   # index 256 = END
    out = bytearray()
    code = read()
    if code == END:
        if strict and (pos + 7) // 8 != len(data):
            raise ValueError("LZW stream does not end where its length says")
        return bytes(out)
    if code >= 256:
        raise ValueError("bad LZW data")
    prev = table[code]
    out += prev
    while True:
        code = read()
        if code == END:
            if strict and (pos + 7) // 8 != len(data):
                raise ValueError("LZW stream does not end where its length says")
            break
        if code < len(table) and code != END:
            entry = table[code]
        elif code == len(table):
            entry = prev + prev[:1]
        else:
            raise ValueError("bad LZW data – too much damage?")
        out += entry
        if len(table) < LIMIT:
            table.append(prev + entry[:1])
        prev = entry
    return bytes(out)

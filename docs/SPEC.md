# DuoScript format, version 1.0

This is the format implemented by this repository: the Python package, `retro/duoscript.c` and `retro/duoscript.cpp`. All three write identical pages, cell for cell, and read each other's output.

It is a reconstruction. The original DuoScript (1992–1994) was designed by my father and programmed in Borland C++ by me; that code sits on floppy disks that have not been read yet. Where this spec and the original differ, the original wins – and this spec will say so once we know.

## 1. Remembered and assumed

| Element | Source |
|---|---|
| The name: two scripts on one page – text for people, dots for machines | Remembered and labels on floppy disks|
| Hamming codes, 4/7 of the bits are information | Remembered |
| Later a "2D Hamming Code" (vertical and horizontal) | Remembered – not implemented; this reconstruction uses quadrant interleaving (section 4) plus a CRC-16 instead |
| Survives a lost corner quarter of the page and a hole the size of a 5-mark coin (about 29 mm) | Remembered |
| Black and white only, binary reading | Remembered |
| PCX for scans and printouts | Remembered |
| LZW to compress the text | Remembered |
| Scan held in EMS memory on a 486 | Remembered |
| Borland C++ 3.1, a 486 with 4 MB of memory, DOS | Remembered (4 MB from a paper note) |
| Rectangular code of whole blocks, blocks 1:1.4, from one block to a full page | Remembered |
| Four large black corner squares outside the code, touching it at the corners – also to find the code on a scanned page mixing text and DuoScript | Remembered |
| Solid black line with an alternating dot ruler outside it, on the top and left edges only | Remembered |
| Rulers between the blocks (a hand scanner covered only a strip of the page) | Remembered |
| Smallest version fits within 5 × 5 cm | Remembered |
| Text padded to fill the code, padding not visible | Remembered |
| Padding with spaces (char 32) | Remembered as "maybe char 32" |
| 300 dpi, for printing and scanning | Remembered |
| Cell = 8 × 8 printer dots (0.677 mm) | Assumed |
| DUOJET, a separate program that optimized inkjet printing by choosing which printer dots to use | Remembered (details not) |
| Block = 28 × 40 cells, corner squares 12 × 12 cells | Assumed |
| Separator = ruler + solid line, 2 cells | Assumed (same motif as the outer edge) |
| Quadrant interleaving (section 4) | Assumed – designed to meet the remembered resilience |
| LZW details (section 5a) | Assumed |
| Fixed shuffle of codeword slots with Borland `rand()`, seed 1992 | Assumed – keeps the padding invisible |
| CRC-16 of the text | Assumed – added so a damaged page fails loudly instead of decoding wrongly |
| Bit order, length header | Assumed |

## 2. Geometry

All coordinates are in cells. `F = 12`, `X0 = Y0 = F + 1 = 13`, `G = 2`.

- **Cell:** 8 × 8 printer dots at 300 dpi = 0.677 mm. Black = 1, white = 0.
- **Block:** 28 cells wide, 40 high. A code is `nbx × nby` blocks.
- **Logical data area:** `Wc = 28·nbx`, `Hc = 40·nby`. Separators are not part of it.
- **Displayed data area:** `Wd = 28·nbx + 2·(nbx−1)`, `Hd = 40·nby + 2·(nby−1)`. Block `(bx, by)` starts at `(X0 + 1 + 30·bx, Y0 + 1 + 42·by)`.
- **Outer top edge:** row `Y0` solid from `X0` to `X0 + Wd`; row `Y0 − 1` is the ruler, black where `(i + 1) % 2 = 1`, counting `i` from `X0`.
- **Outer left edge:** column `X0` solid; column `X0 − 1` ruler, same pattern counted from `Y0`.
- **Right and bottom edges:** nothing.
- **Inner separators,** 2 cells: first the ruler (`(i + 1) % 2` along the separator, counted from the start of the data area), then a solid line. Horizontal separators sit at rows `Y0 + 1 + 42·by − 2` and `− 1`, vertical ones at columns `X0 + 1 + 30·bx − 2` and `− 1`. Horizontal separators are drawn first, vertical ones over them.
- **Corner squares,** 12 × 12, touching the code diagonally: top left at `(X0 − F, Y0 − F)`, top right at `(X0 + 1 + Wd, Y0 − F)`, bottom left at `(X0 − F, Y0 + 1 + Hd)`, bottom right at `(X0 + 1 + Wd, Y0 + 1 + Hd)`.
- **Page:** `(X0 + 1 + Wd + F)` × `(Y0 + 1 + Hd + F)` cells. Image files add 2 white cells of margin on every side.

## 3. Hamming(7,4)

For a nibble with bits `d1 d2 d3 d4` (d1 most significant):

```
p1 = d1 ^ d2 ^ d4
p2 = d1 ^ d3 ^ d4
p3 = d2 ^ d3 ^ d4
codeword = [p1, p2, d1, p3, d2, d3, d4]
```

## 4. Slot layout

Every codeword is spread over all four quadrants of the data area – 2, 2, 2 and 1 bits – so losing a quadrant costs it at most 2 bits, which Hamming(7,4) recovers as erasures.

1. Split the logical data area at `Hc/2` and `Wc/2` into quadrants, in the order top left, top right, bottom left, bottom right.
2. In each quadrant, list the cells along the longer axis: row by row if the quadrant has at least as many rows as columns, otherwise column by column.
3. `half = (size of the smallest quadrant) // 2`. List A = the first `half` cells of the quadrant, list B = the next `half`.
4. Rotate quadrant `i`'s lists A and B left by `ceil(i · half / 4)`.
5. Codewords: `ncw = (8 · half) // 7 // 4 · 4`.
6. For codeword slot `j`, with a running pointer per list:
   - bits 0 and 1 go to quadrant `j % 4`, bits 2 and 3 to `(j + 1) % 4`, bits 4 and 5 to `(j + 2) % 4`. For even `j` the even bit takes the next cell of A and the odd bit the next of B; for odd `j` it's the other way round (so no bit pattern favors one half).
   - bit 6 goes to quadrant `(j + 3) % 4`: the next cell of A if A's pointer ≤ B's, else of B.

Cells left over stay white.

## 5. Encoding

1. **Compress** the data with LZW (5a).
2. **Payload** = compressed length (2 bytes, big-endian) + compressed data + CRC-16 of the original data (2 bytes, big-endian; CRC-16/CCITT-FALSE: polynomial 0x1021, start 0xFFFF, no reflection).
3. **Nibbles:** high nibble first.
4. **Pad** to `ncw` nibbles with spaces (nibbles `2, 0`); a final single nibble is `0`.
5. **Shuffle:** Fisher–Yates over `perm = [0 … ncw−1]` with Borland C++'s `rand()`:
   ```
   s = 1992
   for i = ncw − 1 down to 1:
       s = (s · 22695477 + 1) mod 2^32
       r = (s >> 16) & 0x7FFF
       swap perm[i] and perm[r mod (i + 1)]
   ```
   Data nibble `i` goes to slot `perm[i]`.
6. **Hamming-encode** each slot and write its 7 bits to its cells (section 4).
7. **Draw** separators, edges and corner squares (section 2).

### 5a. LZW

- Codes 0–255 are bytes, 256 is END, new entries start at 257.
- At most 12 bits; once 4,096 codes exist the dictionary is frozen.
- The width of the m-th code (m = 1, 2, …) depends on m alone: `n = min(257 + m − 1, 4096)`, `width = max(9, bit length of n − 1)`.
- After the last pending code comes END. Bits are packed most significant first; the last byte is padded with zeros.

### 5b. PCX

1-bit monochrome PCX: ZSoft header version 5, RLE, 300 × 300 dpi, one plane, bytes per line rounded up to an even number, palette entry 0 black and 1 white. RLE per line: runs of 2–63 equal bytes, or any single byte of 0xC0 or more, are written as `0xC0 | count` and the byte.

## 6. Decoding

1. **Read the cells.** On a clean image: sample each cell center. On a scan or photo, see section 7.
2. **Per slot:** collect the 7 bits (and erasures); pick the nearest codeword, ignoring erased bits. With confidences, weight each bit by its confidence.
3. **Unshuffle:** `nibble[i] = slot[perm[i]]`.
4. **Check:** length header plausible; the padding reads as spaces; the LZW stream ends exactly where the length says; the CRC-16 matches. If a check fails, the decoders retry: the length header first, then the least certain codewords of the text, each with up to three close alternatives, in order of how little the change costs – at most 256 attempts, each of which must pass all checks. A result found this way is flagged, because a 16-bit CRC can accept a wrong candidate by chance (about 1 in 65,536 per attempt).

A wrong decode should fail, not return wrong data. The checks above make that very unlikely.

## 7. Reading scans and photos (Python)

1. **Lighting:** divide by a smooth estimate of the paper brightness (two window sizes are tried).
2. **Corner squares:** distance-transform peaks that are solid inside and mostly light around, with the dark part of the surroundings in a single arc (toward the code). The largest size with at least three matches wins, so a dark torn-off area doesn't pass as a square.
3. **Missing corner:** if only three squares are found, the solid lines next to the missing one are followed and intersected to place it.
4. **Orientation and size:** all four rotations and nearby block counts are tried; the candidate whose solid lines are darkest wins.
5. **Refinement,** three passes:
   - find every solid line near its expected place, line by line, carrying the drift from one block to the next;
   - interpolate along each line, then between lines;
   - read the phase of every dot ruler, cell by cell, which follows stretch inside a block – the job the rulers were made for.
6. **Cells:** sample each center; the confidence is the distance from the threshold. Areas without contrast over 5 × 5 cells – a hole, a patch, a missing piece – are marked as erased.

## 8. Capacity

| Blocks | Code incl. corner squares | Payload |
|---|---|---|
| 1 × 1 | about 37 × 45 mm | 76 bytes |
| 2 × 1 | about 57 × 45 mm | 156 bytes |
| 2 × 2 | about 57 × 73 mm | 316 bytes |
| 3 × 4 | about 77 × 130 mm | 956 bytes |
| 8 × 8 (A4) | about 179 × 244 mm | 5,116 bytes |

Payload = `ncw / 2 − 4` bytes of compressed data. LZW roughly halves English text, so a full A4 page holds about 9,000 characters.

## 9. Tested

- Every quarter missing: decodes (as erasures, and as white or dark patches on a scan).
- A 29 mm hole at every position: decodes on all codes of 3 × 4 blocks and up. On smaller codes the hole is larger than a quarter of the code.
- Phone photos with perspective, uneven light, blur, noise and JPEG; rotated 90°, 180° and 270°.
- A hand scan stretched unevenly by up to ±4 % plus skew.
- A coffee stain about 30 mm across.
- Pages written by the C version, read by Python, and the other way round.

## 10. On 1992 hardware

The original was written in Borland C++ 3.1 and ran on a 486 with 4 MB of memory under DOS in 1992 and 1993. Its programs ran in real mode – protected-mode DOS programs with DPMI came to Borland C++ only later – so a 1-bit A4 scan at 300 dpi, about 1 MB, had to sit in EMS memory (remembered). Borland C++ itself used EMS only to swap program code through its overlay manager; keeping data there took calls to the EMS driver or one of the EMS libraries of the time – which one we used isn't remembered.

Printing had its own program, DUOJET, which chose which of the inkjet printer's dots to use, so the cells came out clean. Printer and scanner both worked at 300 dpi.

Would this reconstruction have run there? The format, yes: the cells of the largest code fit into a bit array of about 12 KB, and Hamming decoding needs a table of 16 codewords. The C version as written, no: it keeps the whole page as one byte per pixel, about 6 MB at 300 dpi, more than the machine had. It would have to work through the page in strips. The photo reader in section 7 would not run there either – it is built for today's phones and computers. How the 1992 version followed stretch and skew with the rulers isn't remembered in detail.

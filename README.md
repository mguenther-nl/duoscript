# DuoScript

**Store data on paper – readable after holes, stains and a torn-off quarter.**

In 1992 my father had an idea: store information itself on paper, not a pointer to it. A phone number, a product code or a whole novel, printed as a grid of black and white dots, protected by Hamming codes and readable decades later with a scanner. I wrote the software in Borland C++. We called it DuoScript: two scripts on one page, text for people and dots for machines – [here's an example](examples/two-scripts.png), where the code says something the text doesn't. The same year, at Denso in Japan, work started on what became the QR code.

The original code is on floppy disks I can't read yet. I'll probably need a [Greaseweazle](https://github.com/keirf/greaseweazle), an open-source USB board that reads floppy disks at the raw magnetic level.

Therefore this repository is a reconstruction from memory, with the help of AI – in modern Python, plus C and C++ versions in the style of the time. If the disks can still be read, I'll compare the original with this reconstruction and record here what memory got right and what it didn't.

![A DuoScript page](examples/article-page.png)

*This page holds a whole article – [We invented a QR code in 1992 – so did someone else](https://mguenther.nl/frontier/we-invented-a-qr-code-in-1992/) – as a formatted RTF document: about 9,700 bytes, LZW-compressed. Decode it yourself, then open it in Word, Pages or TextEdit.*

I think I remember that an A4 page of DuoScript held about 20 KB. I assume we used a smaller dot size back then because we read the pages with a flatbed scanner, which presses the page flat against the glass and lights it evenly. A phone, by contrast, takes the picture freehand: a tiny lens held at an angle, a little camera shake, and image processing that smooths away the finest detail. PaperBack shows what flatbed scans make possible: up to 100 times more per page. DuoScript gives up that capacity so that any phone can read the page.

## Try it

**In your browser:** [mguenther-nl.github.io/duoscript](https://mguenther-nl.github.io/duoscript/) – take a photo of a printed page with your phone, or choose a scan. Under *Create DuoScript* you can turn your own text or a .txt or .rtf file into a page, as an A4 PDF or a PNG. Everything happens on your device; nothing is uploaded. The app is available in English and German; it follows your phone's language, and you can switch in the footer. After the first visit it works offline, and you can add it to your home screen like an app – open it once from there while online.

<p>
  <img src="examples/reader-start.png" width="260" alt="The DuoScript reader on a phone: take a photo or choose an image">
  <img src="examples/reader-decoded.png" width="260" alt="A photo of a page with a quarter torn off, decoded back into the formatted article">
  <img src="examples/reader-blocks.png" width="260" alt="The block map: 48 blocks read cleanly in green, the 16 torn-off blocks in red, rebuilt from the rest">
</p>

**On your computer:**

```bash
pip install git+https://github.com/mguenther-nl/duoscript

duoscript encode letter.txt -o letter.pdf        # A4 PDF, ready to print
duoscript decode photo-of-the-page.jpg           # from a scan or a phone photo
duoscript decode examples/article-page.png -o article.rtf
duoscript info                                    # sizes and capacities
```

Or from Python:

```python
import duoscript

page = duoscript.encode("Paper lasts.".encode())
result = duoscript.decode_image("scan.jpg")
print(result.data.decode())
```

## What it survives

- **A quarter of the page torn off** – any quarter, including the corner squares.
- **A hole the size of a coin** (29 mm) anywhere, on codes of 3 × 4 blocks and up.
- **Coffee stains,** dirt and fading.
- **Pen and marker over the code,** even over a corner square: in a color photo, anything colored is trusted less, because printed DuoScript is black on white – dots under a see-through coffee stain still count.
- **Phone photos:** perspective, uneven light, any rotation.
- **Uneven hand scans:** the rulers between the blocks correct stretch cell by cell – that's what they were for in 1992.

Damage beyond that fails with an error. Every page carries a CRC-16. Near the limit, the reader tries alternatives for its least certain decisions until the checksum agrees – and says so when it had to. A 16-bit checksum can be fooled by chance: in tests about 1 in 1,000 pages damaged right at the limit came back wrong. Pages with ordinary damage decode directly, without that risk.

Right at the limit, luck decides. This page – real coffee, a marker blot over a corner square, two punch holes and a fold – decoded from the same photo on one device and failed on another: a handful of dots came out differently, and that tipped the search.

![A test page with real coffee, a marker blot over a corner square, punch holes and a fold](examples/at-the-limit.jpg)

## How big, how much

| Code | Size | Holds (compressed) |
|---|---|---|
| 1 block | about 37 × 45 mm | 76 bytes – a name and a phone number |
| 2 × 2 blocks | about 57 × 73 mm | 316 bytes |
| 8 × 8 blocks (A4) | about 179 × 244 mm | 5,116 bytes – about 9,000 characters of text |

Each dot is 0.68 mm: 8 × 8 printer dots at 300 dpi, big enough for a phone held in an unsteady hand. That size is a decision for today's phones, so it may differ from the original.

## How it works

Text is compressed with LZW, checksummed, padded with spaces and split into 4-bit pieces. Each piece becomes a 7-bit Hamming(7,4) codeword – 4 bits of information, 3 of protection – and its bits are spread over all four quarters of the code. Lose a quarter, and every codeword still has enough bits left. Four corner squares give position and orientation; solid lines and dot rulers on the top, the left and between the blocks give scale.

The full format is in [docs/SPEC.md](docs/SPEC.md), including a table of what I remember of the original and what this reconstruction assumes.

## Repository

- `src/duoscript/` – Python package: format, LZW, codec, rendering (PNG, PDF, PCX) and the scan and photo reader
- `retro/duoscript.c`, `retro/duoscript.cpp` – C99 and C++17 versions, no libraries, PCX in and out, in the style of the time. They keep the whole page in memory as one byte per pixel, about 6 MB at 300 dpi – more than a 1993 DOS machine with 4 MB had. To run there, they would have to work through the page in strips
- `web/` – the browser app: the Python reader and encoder ported to plain JavaScript, no frameworks, no build step, nothing loaded from other sites
  - `web/js/core.js` – the format: Hamming, layout, LZW, CRC and decoding the cells
  - `web/js/reader.js` – finding the page in a photo, straightening it and reading the cells
  - `web/js/imgops.js` – the image operations the reader needs
  - `web/index.html`, `web/js/app.js`, `web/js/worker.js` – the page itself, with decoding running in the background
  - `web/js/create.js` – creating a page: size choice, PNG and A4 PDF output, and a check that the page reads back
  - `web/i18n/en.json`, `web/i18n/de.json`, `web/js/i18n.js` – every text the app shows, in one file per language. To add a language, copy `en.json` to `web/i18n/<code>.json`, translate the values and add the code in `i18n.js` and `sw.js`; missing texts fall back to English. The app picks the phone's language and offers a switch once there is more than one. `node tests/i18n_keys.mjs` checks that no text is missing.
  - `web/sw.js`, `web/manifest.webmanifest` – offline use and the home-screen icon (bump `VERSION` in `sw.js` when a file changes)
- `docs/SPEC.md` – the format
- `examples/` – the article page as PNG, PDF and PCX, the RTF document it holds, the RTF of the smaller test page, the two-scripts example with its hidden text, a small example and the AI-generated desk photo used as the article's cover
- `tests/` – round trips, damage, scans, photos and compatibility with the C version
  (`tests/web_parity.mjs` checks the browser reader: `npm install --no-save pngjs && node tests/web_parity.mjs`)

```bash
cd retro
gcc -O2 -std=c99 duoscript.c -o duoscript
./duoscript encode ../examples/hello.txt hello.pcx 1 1
./duoscript decode hello.pcx hello-out.txt
```

## Where it could go

The reader can still get better without touching the format: curved or steeply photographed pages, a smarter search for pages right at the damage limit and cleaner handling of black marker.

A new format could go further: Reed–Solomon codes instead of Hamming for more capacity and better resistance to large stains, grayscale or color for more data per dot, a longer checksum for fewer false results near the limit, and different corner squares – three instead of four so the orientation is clear at once, placed inside the code or left out entirely. They were there to find the code on a page full of text, which a camera today can also do by the code's edges and I think they looked different back then, but I cannot remember. A new format would no longer read the pages of 1992, and keeping that format alive is my point of this repository.

## Credits

- **Richard Hamming,** for the [codes](https://ieeexplore.ieee.org/abstract/document/6772729) (1950) at the heart of this.
- **Masahiro Hara and his team at Denso,** for the QR code (1994), which answered the same questions – and two of them better: three corner squares that also show which way up the page is, and Reed-Solomon error correction.
- **Oleh Yuschuk,** whose [PaperBack](https://www.ollydbg.de/Paperbak/) (2007) solved the same problem independently, 15 years later – "to reduce damages caused by coffee pots and other common dangers, blocks are distributed around the page." Version 1.10 by Michael Mohr; a macOS version, [PaperBack 2.0](https://github.com/mike-buffington/PaperBack-2.0), by Mike Buffington. If you want to back up large files on paper, use PaperBack: it holds about 100 times more per page.
- **Delaunator** by Mapbox (ISC) and **robust-predicates** by Vladimir Agafonkin (public domain), bundled in the browser reader.
- My father **Hermann-Josef Guenther,** who had the idea, and insisted I print my source code on paper. He was right.

## Made with AI

This reconstruction was written with Claude (Anthropic). The design decisions came from my memory; Claude wrote most of the code, including the JavaScript port of the reader, and I checked it against what I remember. Where my memory had gaps, Claude's first guesses were sometimes wrong in plausible ways – the spec lists what is remembered and what is assumed. And I am sure I didn't remember all details correctly – but that's a different article.

## The story

[We invented a QR code in 1992 – so did someone else](https://mguenther.nl/frontier/we-invented-a-qr-code-in-1992/) – on mguenther.nl.

## License

MIT – see [LICENSE](LICENSE).

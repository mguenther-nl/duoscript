// Checks that the browser reader (web/js) decodes the example pages like the Python version.
// Run from the repository root:  npm install --no-save pngjs && node tests/web_parity.mjs
import fs from "fs";
import { PNG } from "pngjs";
import { decodeImage } from "../web/js/reader.js";
import { encode, decodeCells } from "../web/js/core.js";

let failed = 0;
const check = (name, ok) => { console.log(`${ok ? "ok  " : "FAIL"} ${name}`); if (!ok) failed++; };

for (const [png, txt] of [["examples/hello.png", "examples/hello.txt"], ["examples/article-page.png", "examples/article.rtf"]]) {
  const im = PNG.sync.read(fs.readFileSync(png));
  const gray = new Float32Array(im.width * im.height);
  for (let i = 0; i < gray.length; i++) gray[i] = (0.299 * im.data[4 * i] + 0.587 * im.data[4 * i + 1] + 0.114 * im.data[4 * i + 2]) / 255;
  const res = decodeImage({ w: im.width, h: im.height, data: gray });
  check(png, Buffer.from(res.data).equals(fs.readFileSync(txt)));
}

// encoder and decoder round trips
const small = new Uint8Array(fs.readFileSync("tests/data/small.txt"));
for (const [nx, ny] of [[1, 1], [2, 2], [3, 4]]) {
  try {
    const page = encode(small, nx, ny);
    const back = decodeCells(page.cells, nx, ny);
    check(`round trip ${nx}x${ny}`, Buffer.from(back.data).equals(Buffer.from(small)));
  } catch (e) { check(`round trip ${nx}x${ny}: ${e.message}`, false); }
}
process.exit(failed ? 1 : 0);

// DuoScript – create a printable page from a text, on this device only.

import { encode, capacity, lzwCompress } from "./core.js";
import { t, num } from "./i18n.js";

const MAX_BLOCKS = 8;           // 8 x 8 blocks still fit on A4 at true size
const CELL_PX = 8;              // 8 x 8 printer dots per cell at 300 dpi = 0.68 mm
const DPI = 300;
const MARGIN = 2;               // white cells around the code, as in the Python version
const A4_PT = [595.276, 841.89];

const $ = (id) => document.getElementById(id);
const els = {
  text: $("ctext"), file: $("cfile"), fileInfo: $("cfile-info"), size: $("csize"), info: $("cinfo"),
  make: $("cmake"), result: $("cresult"), meta: $("cmeta"), check: $("ccheck"), preview: $("cpreview"),
  pdf: $("cpdf"), png: $("cpng"),
};

let fileBytes = null;           // set while a file is chosen; typing clears it
let fileName = "";
let made = null;                // { cells, W, H, nbx, nby, bytes, base }

// ---------------------------------------------------------------- input

function currentBytes() {
  return fileBytes || new TextEncoder().encode(els.text.value);
}

/** Smallest page-shaped code that holds n compressed bytes, as in the Python version: as many rows of
 *  blocks as columns, or one more. Blocks are 1:1.4, so these keep roughly the proportions of a page. */
function chooseSize(need) {
  const sizes = [];
  for (let nx = 1; nx <= MAX_BLOCKS; nx++) for (const ny of [nx, nx + 1]) if (ny <= MAX_BLOCKS) sizes.push([nx, ny]);
  sizes.sort((a, b) => a[0] * a[1] - b[0] * b[1]);
  return sizes.find(([nx, ny]) => capacity(nx, ny) >= need) || null;
}

const fmt = (n) => num(n);
const cm = (cells) => num(cells * CELL_PX / DPI * 2.54, 1);

function codeSize(nbx, nby) {
  const { W, H } = encode(new Uint8Array(0), nbx, nby);
  return { W, H };
}

let infoTimer = 0;
function updateInfo() {
  clearTimeout(infoTimer);
  infoTimer = setTimeout(() => {
    const data = currentBytes();
    els.result.hidden = true;
    made = null;
    if (!data.length) {
      els.info.textContent = "";
      els.make.disabled = true;
      return;
    }
    const need = lzwCompress(data).length;
    const pick = els.size.value === "auto" ? chooseSize(need) : els.size.value.split("x").map(Number);
    const parts = [t("create.bytes", { n: fmt(data.length) }), t("create.compressed", { n: fmt(need) })];
    if (!pick) {
      parts.push(t("create.tooLong", { n: fmt(capacity(MAX_BLOCKS, MAX_BLOCKS)) }));
      els.make.disabled = true;
    } else if (capacity(pick[0], pick[1]) < need) {
      parts.push(t("create.tooLongFor", { nbx: pick[0], nby: pick[1], n: fmt(capacity(pick[0], pick[1])) }));
      els.make.disabled = true;
    } else {
      const { W, H } = codeSize(pick[0], pick[1]);
      parts.push(t("create.fits", { nbx: pick[0], nby: pick[1], w: cm(W), h: cm(H) }));
      els.make.disabled = false;
    }
    els.info.textContent = parts.join(" · ");
  }, 120);
}

// ---------------------------------------------------------------- output

function renderCanvas(cells, W, H, px, margin) {
  const cv = document.createElement("canvas");
  cv.width = (W + 2 * margin) * px;
  cv.height = (H + 2 * margin) * px;
  const ctx = cv.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, cv.width, cv.height);
  ctx.fillStyle = "#000";
  for (let r = 0; r < H; r++) {
    let c = 0;
    while (c < W) {
      if (!cells[r * W + c]) { c++; continue; }
      const c0 = c;
      while (c < W && cells[r * W + c]) c++;
      ctx.fillRect((c0 + margin) * px, (r + margin) * px, (c - c0) * px, px);
    }
  }
  return cv;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** Add a pHYs chunk (300 dpi) right after IHDR, so the PNG prints at true size. */
function withDpi(png) {
  const ppm = Math.round(DPI / 0.0254);
  const chunk = new Uint8Array(21);
  const dv = new DataView(chunk.buffer);
  dv.setUint32(0, 9);
  chunk.set([0x70, 0x48, 0x59, 0x73], 4);          // "pHYs"
  dv.setUint32(8, ppm); dv.setUint32(12, ppm); chunk[16] = 1;
  dv.setUint32(17, crc32(chunk.subarray(4, 17)));
  const at = 8 + 25;                                // signature + IHDR chunk
  const out = new Uint8Array(png.length + chunk.length);
  out.set(png.subarray(0, at)); out.set(chunk, at); out.set(png.subarray(at), at + chunk.length);
  return out;
}

/** A one-page A4 PDF with the code as a 1-bit image, centered at true size. */
function makePdf(cells, W, H) {
  const w = W + 2 * MARGIN, h = H + 2 * MARGIN;
  const rowBytes = Math.ceil(w / 8);
  const img = new Uint8Array(rowBytes * h).fill(0xff);   // 1 = white
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
    if (!cells[r * W + c]) continue;
    const x = c + MARGIN, i = (r + MARGIN) * rowBytes + (x >> 3);
    img[i] &= ~(0x80 >> (x & 7));
  }
  const pt = CELL_PX / DPI * 72;                        // points per cell
  const iw = w * pt, ih = h * pt;
  const x0 = (A4_PT[0] - iw) / 2, y0 = (A4_PT[1] - ih) / 2;
  const f = (v) => v.toFixed(3);
  const content = `q ${f(iw)} 0 0 ${f(ih)} ${f(x0)} ${f(y0)} cm /Im0 Do Q\n`;

  const enc = new TextEncoder();
  const parts = [], offsets = [];
  let len = 0;
  const add = (x) => { const b = typeof x === "string" ? enc.encode(x) : x; parts.push(b); len += b.length; };
  const obj = (n, body, stream) => {
    offsets[n] = len;
    add(`${n} 0 obj\n${body}\n`);
    if (stream) { add("stream\n"); add(stream); add("\nendstream\n"); }
    add("endobj\n");
  };
  add("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n");
  obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  obj(3, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${A4_PT[0]} ${A4_PT[1]}] ` +
         "/Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>");
  obj(4, `<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceGray ` +
         `/BitsPerComponent 1 /Interpolate false /Length ${img.length} >>`, img);
  const cbytes = enc.encode(content);
  obj(5, `<< /Length ${cbytes.length} >>`, cbytes);
  const xref = len;
  let x = "xref\n0 6\n0000000000 65535 f \n";
  for (let n = 1; n <= 5; n++) x += `${String(offsets[n]).padStart(10, "0")} 00000 n \n`;
  add(x + `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  const out = new Uint8Array(len);
  let p = 0;
  for (const b of parts) { out.set(b, p); p += b.length; }
  return out;
}

function download(bytes, name, type) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([bytes], { type }));
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

/** Read the page back with the same decoder as for photos, to be sure it prints a readable code. */
function selfCheck(cells, W, H, bytes) {
  els.check.className = "ccheck";
  els.check.textContent = t("create.checking");
  const cv = renderCanvas(cells, W, H, 4, 6);
  const rgba = cv.getContext("2d").getImageData(0, 0, cv.width, cv.height).data;
  const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
  const done = (ok, msg) => {
    worker.terminate();
    els.check.className = "ccheck " + (ok ? "ok" : "bad");
    els.check.textContent = msg;
  };
  worker.onmessage = (ev) => {
    const m = ev.data;
    if (m.type === "done") {
      const got = new Uint8Array(m.result.data);
      const same = got.length === bytes.length && got.every((v, i) => v === bytes[i]);
      done(same, t(same ? "create.checkOk" : "create.checkWrong"));
    } else if (m.type === "error") {
      done(false, t("create.checkError", { msg: m.message }));
    }
  };
  worker.onerror = () => done(false, t("create.checkNoRun"));
  worker.postMessage({ w: cv.width, h: cv.height, rgba: rgba.buffer }, [rgba.buffer]);
}

function make() {
  const data = currentBytes();
  if (!data.length) return;
  const need = lzwCompress(data).length;
  const pick = els.size.value === "auto" ? chooseSize(need) : els.size.value.split("x").map(Number);
  if (!pick || capacity(pick[0], pick[1]) < need) return;
  const [nbx, nby] = pick;
  const { cells, W, H } = encode(data, nbx, nby);
  const base = fileName ? fileName.replace(/\.[^.]*$/, "").replace(/[^\w.-]+/g, "-") + "-duoscript" : "duoscript-page";
  made = { cells, W, H, nbx, nby, bytes: data, base };
  const view = renderCanvas(cells, W, H, 2, MARGIN);
  els.preview.replaceChildren(view);
  els.meta.textContent = t("create.meta", { nbx, nby, n: fmt(data.length), w: cm(W), h: cm(H) });
  els.result.hidden = false;
  els.result.scrollIntoView({ behavior: "smooth", block: "start" });
  selfCheck(cells, W, H, data);
}

// ---------------------------------------------------------------- wiring

for (let nx = 1; nx <= MAX_BLOCKS; nx++) for (let ny = nx; ny <= MAX_BLOCKS; ny++) {
  const o = document.createElement("option");
  o.value = `${nx}x${ny}`;
  o.textContent = t("create.option", { nbx: nx, nby: ny, n: fmt(capacity(nx, ny)) });
  els.size.append(o);
}

els.text.addEventListener("input", () => {
  if (fileBytes) { fileBytes = null; fileName = ""; els.fileInfo.textContent = ""; }
  updateInfo();
});
els.size.addEventListener("change", updateInfo);
els.file.addEventListener("change", async () => {
  const f = els.file.files[0];
  els.file.value = "";
  if (!f) return;
  fileBytes = new Uint8Array(await f.arrayBuffer());
  fileName = f.name;
  els.text.value = "";
  els.fileInfo.textContent = t("create.usingFile", { name: f.name });
  updateInfo();
});
els.make.addEventListener("click", make);
els.pdf.addEventListener("click", () => {
  if (made) download(makePdf(made.cells, made.W, made.H), made.base + ".pdf", "application/pdf");
});
els.png.addEventListener("click", () => {
  if (!made) return;
  renderCanvas(made.cells, made.W, made.H, CELL_PX, MARGIN).toBlob(async (blob) => {
    download(withDpi(new Uint8Array(await blob.arrayBuffer())), made.base + ".png", "image/png");
  }, "image/png");
});

// switch between decoding and creating; #create opens the second page directly
const tabs = { decode: $("tab-decode"), create: $("tab-create") };
const panels = { decode: $("mode-decode"), create: $("mode-create") };
function setMode(mode, push) {
  for (const k of ["decode", "create"]) {
    tabs[k].setAttribute("aria-selected", String(k === mode));
    panels[k].hidden = k !== mode;
  }
  document.body.classList.toggle("mode-create", mode === "create");
  if (push) history.replaceState(null, "", mode === "create" ? "#create" : location.pathname + location.search);
}
tabs.decode.addEventListener("click", () => setMode("decode", true));
tabs.create.addEventListener("click", () => setMode("create", true));
setMode(location.hash === "#create" ? "create" : "decode", false);
updateInfo();

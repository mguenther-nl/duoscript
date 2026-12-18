// DuoScript – reader page logic. Images are decoded on this device only.

import { isRtf, rtfToHtml } from "./rtf.js";
import { t, num } from "./i18n.js";

const MAX_SIDE = 2800;          // larger photos are scaled down: enough for an A4 page, kind to phone memory

const $ = (id) => document.getElementById(id);
const els = {
  camera: $("camera"), file: $("file"), sample: $("sample"), drop: $("drop"),
  status: $("status"), statusText: $("status-text"), preview: $("preview"),
  result: $("result"), text: $("text"), rich: $("rich"), meta: $("meta"), warn: $("warn"), map: $("map"),
  copy: $("copy"), save: $("save"), error: $("error"), errorText: $("error-text"),
};

let worker = null;
let busy = false;
let lastText = "";
let lastBytes = null;
let lastIsRtf = false;

function show(el, on) { el.hidden = !on; }

function setStatus(msg) {
  els.statusText.textContent = msg;
  show(els.status, !!msg);
}

function fail(msg) {
  setStatus("");
  els.errorText.textContent = msg;
  show(els.error, true);
  busy = false;
  document.body.classList.remove("busy");
}

async function loadBitmap(blob) {
  try {
    return await createImageBitmap(blob, { imageOrientation: "from-image" });
  } catch {
    // older Safari: go through an <img>
    const url = URL.createObjectURL(blob);
    try {
      const im = new Image();
      im.decoding = "async";
      im.src = url;
      await im.decode();
      return im;
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }
}

function toGray(source) {
  const sw = source.width, sh = source.height;
  const s = Math.min(1, MAX_SIDE / Math.max(sw, sh));
  const w = Math.max(1, Math.round(sw * s)), h = Math.max(1, Math.round(sh * s));
  const canvas = document.createElement("canvas");
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, 0, 0, w, h);
  const rgba = ctx.getImageData(0, 0, w, h).data;
  return { w, h, rgba, canvas };
}

function decodeText(bytes) {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return new TextDecoder("windows-1252").decode(bytes); }
}

function drawMap(res) {
  const { nbx, nby, blockQuality } = res;
  els.map.innerHTML = "";
  els.map.style.gridTemplateColumns = `repeat(${nbx}, 1fr)`;
  els.map.style.aspectRatio = `${nbx * 28} / ${nby * 40}`;
  blockQuality.forEach((q, i) => {
    const d = document.createElement("div");
    const pct = Math.round(q * 100);
    d.className = "blk " + (q > 0.97 ? "good" : q > 0.6 ? "fair" : "lost");
    d.title = t("result.block", { x: (i % nbx) + 1, y: Math.floor(i / nbx) + 1, pct });
    els.map.appendChild(d);
  });
}

function showResult(res) {
  lastBytes = res.data;
  lastIsRtf = isRtf(res.data);
  if (lastIsRtf) {
    const doc = rtfToHtml(res.data);
    lastText = doc.text;
    els.rich.innerHTML = doc.html;          // built from escaped text only
  } else {
    lastText = decodeText(res.data);
    els.text.value = lastText;
  }
  show(els.rich, lastIsRtf);
  show(els.text, !lastIsRtf);
  els.save.textContent = t(lastIsRtf ? "result.saveRtf" : "result.saveTxt");
  const bytes = res.data.length;
  const lost = res.blockQuality.filter(q => q <= 0.6).length;
  const parts = [t("result.blocks", { nbx: res.nbx, nby: res.nby }), t(lastIsRtf ? "result.bytesRtf" : "result.bytes", { n: num(bytes) })];
  if (res.corrected) parts.push(t("result.corrected", { count: res.corrected, n: num(res.corrected) }));
  if (lost) parts.push(t("result.lost", { count: lost, lost, total: res.blockQuality.length }));
  if (!res.corrected && !lost) parts.push(t("result.clean"));
  els.meta.textContent = parts.join(" · ");
  els.warn.hidden = !res.searched;
  els.warn.textContent = res.searched ? t("result.searched") : "";
  drawMap(res);
  show(els.result, true);
  els.result.scrollIntoView({ behavior: "smooth", block: "start" });
}

async function run(blob) {
  if (busy) return;
  busy = true;
  document.body.classList.add("busy");
  show(els.error, false);
  show(els.result, false);
  setStatus(t("status.opening"));
  let src;
  try { src = await loadBitmap(blob); }
  catch { return fail(t("error.open")); }
  const sw0 = src.width, sh0 = src.height;
  const { w, h, rgba, canvas } = toGray(src);
  lastSize = `${sw0}×${sh0} → ${w}×${h}`;
  if (src.close) src.close();
  els.preview.replaceChildren(canvas);
  show(els.preview, true);

  if (!worker) worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
  worker.onmessage = (ev) => {
    const m = ev.data;
    if (m.type === "progress") setStatus(t(m.key, m.vars));
    else if (m.type === "done") {
      setStatus("");
      busy = false;
      document.body.classList.remove("busy");
      showResult(m.result);
    } else if (m.type === "error") {
      fail(friendly(m.message));
    }
  };
  worker.onerror = (e) => { worker = null; fail(t("error.crashed", { msg: e.message || t("error.unknown") })); };
  setStatus(t("status.looking"));
  worker.postMessage({ w, h, rgba: rgba.buffer }, [rgba.buffer]);
}

let lastSize = "";
function friendly(msg) {
  // the details stay in English: they are for troubleshooting, not for reading
  const details = "\n\nDetails: " + msg + (lastSize ? ` · photo ${lastSize}` : "") + " · build " + (document.getElementById("build")?.textContent || "?");
  if (/no corner squares|need at least 3/.test(msg))
    return t("error.corners") + details;
  return t("error.decode") + details;
}

els.camera.addEventListener("change", (e) => { const f = e.target.files[0]; if (f) run(f); e.target.value = ""; });
els.file.addEventListener("change", (e) => { const f = e.target.files[0]; if (f) run(f); e.target.value = ""; });
els.sample.addEventListener("click", async () => {
  try {
    const r = await fetch("samples/torn-page.jpg");
    if (!r.ok) throw new Error(r.statusText);
    run(await r.blob());
  } catch (e) { fail(t("error.sample", { msg: e.message })); }
});

els.copy.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(lastText);
    els.copy.textContent = t("result.copied");
  } catch {
    els.text.select();
    document.execCommand("copy");
    els.copy.textContent = t("result.copied");
  }
  setTimeout(() => (els.copy.textContent = t("result.copy")), 1600);
});
els.save.addEventListener("click", () => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(lastIsRtf
    ? new Blob([lastBytes], { type: "application/rtf" })
    : new Blob([lastText], { type: "text/plain;charset=utf-8" }));
  a.download = lastIsRtf ? "duoscript.rtf" : "duoscript.txt";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

// drag and drop on desktop
["dragenter", "dragover"].forEach(t => els.drop.addEventListener(t, (e) => { e.preventDefault(); els.drop.classList.add("over"); }));
["dragleave", "drop"].forEach(t => els.drop.addEventListener(t, (e) => { e.preventDefault(); els.drop.classList.remove("over"); }));
els.drop.addEventListener("drop", (e) => { const f = e.dataTransfer.files[0]; if (f) run(f); });
document.addEventListener("paste", (e) => {
  if (document.body.classList.contains("mode-create")) return;   // pasting text into the creator
  const item = [...(e.clipboardData?.items || [])].find(i => i.type.startsWith("image/"));
  if (item) run(item.getAsFile());
});

// keep working offline: store the app's files on this device
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("sw.js").catch(() => { /* still works online */ });
    // the worker only becomes active once every file is stored, so this is the moment it works offline
    navigator.serviceWorker.ready.then(() => {
      const el = document.getElementById("offline");
      if (el) el.hidden = false;
    });
  });
}

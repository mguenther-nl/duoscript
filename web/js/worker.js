// Runs the decoder off the main thread so the page stays responsive.
import { decodeImage } from "./reader.js";

self.onmessage = (ev) => {
  const { w, h } = ev.data;
  const rgba = new Uint8ClampedArray(ev.data.rgba);
  try {
    const n = w * h;
    const gray = new Float32Array(n), r = new Float32Array(n), g = new Float32Array(n), b = new Float32Array(n);
    let colored = false;
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      r[i] = rgba[j] / 255; g[i] = rgba[j + 1] / 255; b[i] = rgba[j + 2] / 255;
      gray[i] = 0.299 * r[i] + 0.587 * g[i] + 0.114 * b[i];
      if (!colored && (rgba[j] !== rgba[j + 1] || rgba[j + 1] !== rgba[j + 2])) colored = true;
    }
    const res = decodeImage({ w, h, data: gray }, {
      rgb: colored ? [{ w, h, data: r }, { w, h, data: g }, { w, h, data: b }] : null,
      onProgress: (key, vars) => self.postMessage({ type: "progress", key, vars }),
    });
    self.postMessage({ type: "done", result: res }, [res.data.buffer]);
  } catch (e) {
    self.postMessage({ type: "error", message: e && e.message ? e.message : String(e) });
  }
};

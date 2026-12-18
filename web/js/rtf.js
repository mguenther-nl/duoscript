// A small RTF reader for showing decoded RTF documents: paragraphs, bold, italic,
// underline, headings (by font size), links and the usual special characters.
// Everything else is skipped. Returns { html, text }; html is built from escaped text only.

const CP1252 = { 0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021,
  0x88: 0x2c6, 0x89: 0x2030, 0x8a: 0x160, 0x8b: 0x2039, 0x8c: 0x152, 0x8e: 0x17d, 0x91: 0x2018, 0x92: 0x2019,
  0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014, 0x98: 0x2dc, 0x99: 0x2122, 0x9a: 0x161,
  0x9b: 0x203a, 0x9c: 0x153, 0x9e: 0x17e, 0x9f: 0x178 };
const SYMBOLS = { endash: "\u2013", emdash: "\u2014", lquote: "\u2018", rquote: "\u2019", ldblquote: "\u201c",
  rdblquote: "\u201d", bullet: "\u2022", tab: "\t", line: "\n", emspace: "\u2003", enspace: "\u2002", "~": "\u00a0" };
const SKIP = new Set(["fonttbl", "colortbl", "stylesheet", "info", "pict", "header", "footer", "listtable", "listoverridetable", "themedata", "colorschememapping", "latentstyles", "datastore", "xmlnstbl", "rsidtbl", "generator"]);

export const isRtf = (bytes) => bytes.length > 5 && String.fromCharCode(...bytes.subarray(0, 5)) === "{\\rtf";

const escHtml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function rtfToHtml(bytes) {
  const s = Array.from(bytes, b => String.fromCharCode(b)).join("");
  let st = { b: false, i: false, u: false, fs: 24, skip: false, uc: 1, inst: false, link: null };
  const stack = [];
  const paras = [];
  let runs = [];
  let instText = "";
  let pendingLink = null;
  let skipChars = 0;

  const emit = (ch) => {
    if (st.skip) return;
    if (st.inst) { instText += ch; return; }
    if (skipChars > 0) { skipChars--; return; }
    const last = runs[runs.length - 1];
    const fmt = { b: st.b, i: st.i, u: st.u, fs: st.fs, link: st.link };
    if (last && last.b === fmt.b && last.i === fmt.i && last.u === fmt.u && last.fs === fmt.fs && last.link === fmt.link) last.t += ch;
    else runs.push({ ...fmt, t: ch });
  };
  const endPara = () => { paras.push(runs); runs = []; };

  let i = 0;
  let groupStart = false;
  while (i < s.length) {
    const c = s[i];
    if (c === "{") { stack.push({ ...st }); groupStart = true; i++; continue; }
    if (c === "}") {
      const wasInst = st.inst;
      st = stack.pop() || st;
      if (wasInst && !st.inst) {
        const m = instText.match(/HYPERLINK\s+"([^"]+)"/);
        pendingLink = m ? m[1] : null;
        instText = "";
      }
      i++; groupStart = false; continue;
    }
    if (c === "\\") {
      const n = s[i + 1];
      if (n === "\\" || n === "{" || n === "}") { emit(n); i += 2; groupStart = false; continue; }
      if (n === "'") { const code = parseInt(s.substr(i + 2, 2), 16); emit(String.fromCharCode(CP1252[code] || code)); i += 4; continue; }
      if (n === "*") { st.skip = true; i += 2; continue; }
      if (n === "~" ) { emit(SYMBOLS["~"]); i += 2; continue; }
      if (n === "\n" || n === "\r") { endPara(); i += 2; continue; }
      const m = /^([a-zA-Z]+)(-?\d+)? ?/.exec(s.slice(i + 1, i + 40));
      if (!m) { i += 2; continue; }
      const word = m[1], arg = m[2] !== undefined ? parseInt(m[2], 10) : null;
      i += 1 + m[0].length;
      const first = groupStart; groupStart = false;
      if (word === "fldinst") { st.inst = true; st.skip = false; instText = ""; continue; }
      if (first && SKIP.has(word)) { st.skip = true; continue; }
      if (st.skip) continue;
      switch (word) {
        case "par": case "sect": case "page": endPara(); break;
        case "b": st.b = arg !== 0; break;
        case "i": st.i = arg !== 0; break;
        case "ul": st.u = arg !== 0; break;
        case "ulnone": st.u = false; break;
        case "plain": st.b = st.i = st.u = false; st.fs = 24; break;
        case "fs": st.fs = arg || 24; break;
        case "uc": st.uc = arg ?? 1; break;
        case "u": { let cp = arg; if (cp < 0) cp += 65536; emit(String.fromCodePoint(cp)); skipChars = st.uc; break; }
        case "fldrslt": st.link = pendingLink; break;
        default: if (SYMBOLS[word] !== undefined) emit(SYMBOLS[word]);
      }
      continue;
    }
    if (c === "\n" || c === "\r") { i++; continue; }
    groupStart = false;
    emit(c);
    i++;
  }
  if (runs.length) endPara();

  // build HTML and plain text
  let html = "", text = "";
  for (const p of paras) {
    const plain = p.map(r => r.t).join("");
    if (!plain.trim()) continue;
    const maxFs = Math.max(...p.map(r => r.fs));
    const allBold = p.every(r => r.b || !r.t.trim());
    const tag = allBold && maxFs >= 34 ? "h2" : allBold && maxFs >= 28 ? "h3" : "p";
    let inner = "";
    for (const r of p) {
      let h = escHtml(r.t);
      if (r.u && !r.link) h = `<u>${h}</u>`;
      if (r.i) h = `<em>${h}</em>`;
      if (r.b && tag === "p") h = `<strong>${h}</strong>`;
      if (r.link && /^https?:\/\//.test(r.link)) h = `<a href="${escHtml(r.link)}" target="_blank" rel="noopener noreferrer">${h}</a>`;
      inner += h;
    }
    html += `<${tag}>${inner}</${tag}>\n`;
    text += plain.replace(/\s+$/, "") + "\n\n";
  }
  return { html, text: text.trim() + "\n" };
}

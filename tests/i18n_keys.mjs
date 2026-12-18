// Checks that every text key used by the web app exists in i18n/en.json, and lists keys
// that other language files are still missing (those fall back to English).
// Run: node tests/i18n_keys.mjs
import { readFileSync, readdirSync } from "node:fs";
const web = new URL("../web/", import.meta.url);
const read = (p) => readFileSync(new URL(p, web), "utf8");
const used = new Set();
for (const f of ["js/app.js", "js/create.js", "js/reader.js"]) {
  for (const m of read(f).matchAll(/\bt\(\s*(?:[^()"]*\?\s*)?"([\w.]+)"(?:\s*:\s*"([\w.]+)")?/g)) { used.add(m[1]); if (m[2]) used.add(m[2]); }
  for (const m of read(f).matchAll(/onProgress\(\s*(?:[^()"]*\?\s*)?"([\w.]+)"(?:\s*:\s*"([\w.]+)")?/g)) { used.add(m[1]); if (m[2]) used.add(m[2]); }
}
for (const m of read("index.html").matchAll(/data-i18n(?:-html)?="([\w.]+)"/g)) used.add(m[1]);
for (const m of read("index.html").matchAll(/data-i18n-attr="([^"]+)"/g))
  for (const pair of m[1].split(";")) used.add(pair.split(":")[1].trim());
used.add("page.title"); used.add("page.description");
const en = JSON.parse(read("i18n/en.json"));
let bad = 0;
for (const k of used) if (!(k in en)) { console.log("missing in en.json:", k); bad++; }
for (const k of Object.keys(en)) if (!used.has(k)) console.log("unused in en.json:", k);
for (const f of readdirSync(new URL("i18n/", web)).filter((f) => f.endsWith(".json") && f !== "en.json")) {
  const other = JSON.parse(read("i18n/" + f));
  const miss = Object.keys(en).filter((k) => !(k in other));
  console.log(`${f}: ${miss.length ? miss.length + " keys fall back to English: " + miss.join(", ") : "complete"}`);
}
console.log(bad ? `${bad} missing` : `ok – ${used.size} keys used, all in en.json`);
process.exit(bad ? 1 : 0);

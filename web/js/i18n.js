// DuoScript – the texts people see. Each language is one JSON file in i18n/, e.g. i18n/en.json.
// To add a language: copy en.json to i18n/<code>.json, translate the values, add the code to
// LANGUAGES below and the file to FILES in sw.js. Missing keys fall back to English.
// The English text inside index.html is only a fallback for the moment before the JSON loads.

export const LANGUAGES = { en: "English", de: "Deutsch" };
const STORE = "duoscript-lang";

function pick() {
  try {
    const saved = localStorage.getItem(STORE);
    if (saved && saved in LANGUAGES) return saved;
  } catch { /* storage may be blocked */ }
  for (const l of navigator.languages || [navigator.language || "en"]) {
    const base = String(l).toLowerCase().split("-")[0];
    if (base in LANGUAGES) return base;
  }
  return "en";
}

export const lang = pick();

async function load(code) {
  try {
    const r = await fetch(`i18n/${code}.json`);
    return r.ok ? await r.json() : {};
  } catch { return {}; }
}

const en = await load("en");
const cur = lang === "en" ? en : await load(lang);

/** The text for key, with {name} placeholders filled from vars. A value may also be
 *  { "one": …, "other": … }, chosen by vars.count (or vars.n). */
export function t(key, vars = {}) {
  let s = key in cur ? cur[key] : key in en ? en[key] : key;
  if (s && typeof s === "object") s = (("count" in vars ? vars.count : vars.n) === 1 ? s.one : s.other) ?? s.other ?? "";
  return String(s).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
}

const locale = lang === "en" ? "en-US" : lang;
/** Numbers in the reader's own format: 5,000 in English, 5.000 in German. */
export function num(n, decimals = 0) {
  return Number(n).toLocaleString(locale, { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

/** Remember a language choice and reload the page in it. */
export function setLanguage(code) {
  try { localStorage.setItem(STORE, code); } catch { /* ignore */ }
  location.reload();
}

/** Fill every element marked with data-i18n (text), data-i18n-html (text with links or buttons,
 *  from our own JSON) or data-i18n-attr ("placeholder:key; aria-label:key"). */
function applyPage() {
  document.documentElement.lang = lang;
  document.title = t("page.title");
  document.querySelector('meta[name="description"]')?.setAttribute("content", t("page.description"));
  for (const el of document.querySelectorAll("[data-i18n]")) el.textContent = t(el.dataset.i18n);
  for (const el of document.querySelectorAll("[data-i18n-html]")) el.innerHTML = t(el.dataset.i18nHtml);
  for (const el of document.querySelectorAll("[data-i18n-attr]")) {
    for (const pair of el.dataset.i18nAttr.split(";")) {
      const [attr, key] = pair.split(":").map((x) => x.trim());
      if (attr && key) el.setAttribute(attr, t(key));
    }
  }
  // a language switch in the footer, once there is more than one language
  const codes = Object.keys(LANGUAGES);
  const slot = document.getElementById("lang");
  if (slot && codes.length > 1) {
    slot.replaceChildren(...codes.flatMap((c, i) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "link";
      b.textContent = c.toUpperCase();
      b.setAttribute("aria-label", LANGUAGES[c]);
      if (c === lang) b.setAttribute("aria-current", "true");
      b.addEventListener("click", () => setLanguage(c));
      return i ? [document.createTextNode(" | "), b] : [b];
    }));
    slot.hidden = false;
  }
}

applyPage();

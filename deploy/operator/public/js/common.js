/** @file Formats text, icons and links shared by the operator views. */
const $ = (selector) => document.querySelector(selector);
const pad = (n) => String(n).padStart(2, "0");
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const escapeHTML = (s) =>
  String(s)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
function terms(q) {
  const raw = q.trim();
  return new RegExp(raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
}
const match = (hay, q) => terms(q).test(hay);
const who = { u: "Client", a: "Server" };
function formatText(text, q) {
  if (q.trim() && match(text, q)) {
    const chunks = [];
    let start = 0;
    for (const item of text.matchAll(terms(q))) {
      chunks.push(
        escapeHTML(text.slice(start, item.index)),
        `<mark>${escapeHTML(item[0])}</mark>`,
      );
      start = item.index + item[0].length;
    }
    chunks.push(escapeHTML(text.slice(start)));
    return chunks.join("");
  }
  return escapeHTML(text);
}
function presentMessage(html) {
  // Preserve the original characters for exact text and copying, while rendering emphasis.
  const hidden = (s) => `<span class="sourceDelimiter">${s}</span>`;
  return html
    .replace(
      /\*\*([^*\n]+?)\*\*/g,
      (_, s) => `${hidden("**")}<strong>${s}</strong>${hidden("**")}`,
    )
    .replace(
      /\x60([^\x60\n]+?)\x60/g,
      (_, s) => `${hidden("&#96;")}<code>${s}</code>${hidden("&#96;")}`,
    );
}

const ICONS = {
  find: "M20 20l-5-5 M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0",
  pulse: "M2 12h5l3-9 4 18 3-9h5",
  arrow: "M5 12h14m-6-6 6 6-6 6",
  clock: "M12 6v6l4 2M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0",
  alerts: "M12 2 4 5v6c0 5 3 8 8 11 5-3 8-6 8-11V5z M12 7v5 M12 16h.01",
  table: "M3 4H21V20H3ZM3 9H21M3 14H21M10 4V20",
  compare: "M3 8h17m-5-5 5 5-5 5M21 16H4m5 5-5-5 5-5",
  help: "M9 9a3 3 0 1 1 4 2.8Q12 12.5 12 14M12 17v.1M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0",
  tracks:
    "M3 6h4m4 0h10M3 12h10m4 0h4M3 18h5m4 0h9M11 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0M17 12a2 2 0 1 1-4 0 2 2 0 0 1 4 0M12 18a2 2 0 1 1-4 0 2 2 0 0 1 4 0",
  zoomIn:
    "M16 16l5 5M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0M7 10.5h7M10.5 7v7",
  zoomOut: "M16 16l5 5M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0M7 10.5h7",
  center:
    "M12 2v4m0 12v4M2 12h4m12 0h4M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0M14 12a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
  fitRange: "M8 4H4v16h4M16 4h4v16h-4M7 12h10M9 10l-2 2 2 2M15 10l2 2-2 2",
  down: "M5 9l7 7 7-7",
};
const icon = (n) =>
  `<svg width="16" height="16" aria-hidden="true" viewBox="0 0 24 24" stroke="currentColor" fill="none" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${ICONS[n]}"/></svg>`;
let view;
let params;
function editQuery(query, edits) {
  for (const [key, val] of Object.entries(edits)) {
    if (val === null || val === -1 || val === "") {
      query.delete(key);
    } else {
      query.set(key, val);
    }
  }
}
function path(page, edits = {}, initial = params) {
  const q = new URLSearchParams(initial);
  editQuery(q, edits);
  return `#${page}${q.size ? `?${q}` : ""}`;
}

// Preserve whole words in previews. Only escaped text is inserted into markup.
function excerpt(text, max = 155) {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return escapeHTML(clean);
  const end = clean.lastIndexOf(" ", max);
  return escapeHTML(`${end > 0 ? clean.slice(0, end) : clean.split(" ")[0]}…`);
}

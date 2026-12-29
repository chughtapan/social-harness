/** @file Keeps timeline and message selections in reader links and restores navigation history. */
const startCollapsed = () => view === "alerts" || params.has("pair");
const readerFields = [
  "msg",
  "at",
  "record",
  "origin",
  "panel",
  "find",
  "scale",
  "begin",
  "span",
  "speaker",
  "tracks",
  "timeline",
  "lanes",
  "opened",
  "only",
  "reveal",
  "layout",
  "versus",
  "target",
];
const withoutReader = Object.fromEntries(readerFields.map((k) => [k, null]));
const listPositions = new Map();
let savingReader;
history.scrollRestoration = "manual";

function readingState() {
  const m = $(".paper .message.isCurrent");
  if (!tx || !m) return {};
  const focused = tx.selected.size < tx.groups.size;
  const zoomed = tx.span < tx.total;
  const expanded = !$("#timeGrid").hidden;
  return {
    msg: m.dataset.m,
    at: m.dataset.receipt,
    find: $("#within").value,
    scale: tx.defaultMode === tx.mode ? null : tx.mode,
    begin: zoomed ? tx.left : null,
    span: zoomed ? tx.span : null,
    speaker: tx.roles.size === 1 ? [...tx.roles][0] : null,
    tracks: focused ? [...tx.selected].join(",") : null,
    timeline:
      expanded !== startCollapsed() ? null : expanded ? "open" : "closed",
    lanes: tx.expanded ? "open" : null,
    opened: [...tx.opened].join(","),
  };
}
function rememberReader() {
  clearTimeout(savingReader);
  if (!tx || main.hasAttribute("aria-busy") || !$(".reading")) return;
  for (const [key, value] of Object.entries(readingState())) {
    if (value === null || value === "") params.delete(key);
    else params.set(key, value);
  }
  if (view !== "alerts") params.delete("event");
  params.delete("reveal");
  const hash = path(view);
  if (hash !== location.hash) history.replaceState(history.state, "", hash);
  for (const a of txAll("[data-panel]")) {
    const panel = a.dataset.panel;
    const layout = a.dataset.layout ?? params.get("layout");
    a.href = path(view, { panel, layout, record: null });
  }
}
function deferSave() {
  if (!tx || main.hasAttribute("aria-busy")) return;
  clearTimeout(savingReader);
  savingReader = setTimeout(rememberReader, 120);
}
function restoreTimeline() {
  const scale = params.get("scale");
  if (["time", "order", "utc"].includes(scale)) {
    tx.mode = $("#clockMode").value = scale;
    setBounds();
  }
  const indexes = (key) =>
    (params.get(key) || "")
      .split(",")
      .map(Number)
      .filter((i) => tx.groups.has(i));
  const ids = indexes("tracks");
  if (ids.length) tx.selected = new Set(ids);
  const speaker = params.get("speaker");
  if (speaker === "a" || speaker === "u") tx.roles = new Set([speaker]);
  tx.expanded = params.get("lanes") === "open";
  tx.opened = new Set(indexes("opened"));
  const span = Number(params.get("span")),
    left = Number(params.get("begin"));
  renderTracks();
  if (span > 0 && Number.isFinite(left)) setWindow(left, span);
  else updatePlot();
  stampRows();
  if (
    params.has("timeline")
      ? params.get("timeline") === "closed"
      : startCollapsed()
  )
    $("#foldTime").click();
}

// Only the fragment travels with a copied link. Scroll offsets and open source
// disclosures belong to this browser's history entry, never to session storage.
function rememberPlace() {
  const opened = txAll("main details").flatMap((el, i) =>
    el.open && !el.matches(".rangePicker") ? [i] : [],
  );
  history.replaceState(
    { opened, top: scrollY, inside: $(".transcript")?.scrollTop },
    "",
  );
  if (!$(".reading")) listPositions.set(location.hash, scrollY);
}
function restorePlace() {
  const state = history.state;
  if (state?.opened) {
    const all = txAll("main details");
    for (const i of state.opened) if (all[i]) all[i].open = true;
    const box = $(".transcript");
    if (box && state.inside !== undefined) box.scrollTop = state.inside;
    window.scrollTo(0, state.top);
  } else if (!$(".reading") && listPositions.has(location.hash)) {
    window.scrollTo(0, listPositions.get(location.hash));
  }
}
document.addEventListener(
  "click",
  (e) => {
    const a = e.target.closest("a[href]");
    if (!a || a.classList.contains("skip") || a.hasAttribute("data-jump"))
      return;
    if (tx) {
      rememberReader();
      if (a.hasAttribute("data-record-target")) {
        a.href = path(view, {
          panel: "events",
          record: a.dataset.recordTarget,
          msg: a.closest(".message").dataset.m,
          at: a.closest(".message").dataset.receipt,
        });
      }
    }
    if (!e.metaKey && !e.ctrlKey) rememberPlace();
  },
  true,
);
document.addEventListener("input", (e) => {
  if (e.target.id === "within") deferSave();
});
document.addEventListener("click", (e) => {
  if (e.target.closest(".chrono")) deferSave();
});

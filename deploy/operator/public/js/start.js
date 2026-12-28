/** @file Loads operator views and preserves list filters in reader links. */
const pages = {
  overview: { title: "Overview", icon: "table" },
  conversations: { title: "Conversations", icon: "traces" },
  alerts: { title: "Alerts", icon: "alerts" },
  configuration: { title: "Configuration", icon: "tracks" },
};
const filters = {
  "conversation.message-received": "Received",
  "firewall.allowed": "Allowed",
  "firewall.blocked": "Blocked",
  "monitoring.type-inference-run": "Inference runs",
  "monitoring.alert": "Alerts",
};
const main = $("main");
const listUrl = () => path(view, { id: null, event: null, msg: null });
const listLinks = {};
const formatNumber = (n) =>
  n.toLocaleString("en-US", { maximumSignificantDigits: 8 });

function stamp(timestamp, precision = 0) {
  const iso = new Date(timestamp).toISOString();
  return `<time datetime="${iso}" title="${iso}">${iso.slice(0, 10)} ${iso.slice(11, precision === 3 ? 23 : 19)} UTC</time>`;
}
function heading(text, extra = "") {
  return `<div class="headrow"><h1>${escapeHTML(text)}</h1>${extra ? `<span class="overviewStats">${escapeHTML(extra)}</span>` : ""}</div>`;
}
function table(labels, rows, empty) {
  if (!rows.length) return `<p class="noData">${empty}</p>`;
  return `<table class="records"><thead><tr>${labels.map((label) => `<th scope="col">${label}</th>`).join("")}</tr></thead>
 <tbody>${rows.map((row) => `<tr>${row.map((cell, j) => `<td data-label="${labels[j]}">${cell}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
}
function overview({ name, counts, telemetry, config }) {
  const indicators = [
    ["Conversations", counts.conversations, "#conversations"],
    ["Clients", counts.clients, "#conversations"],
    [
      "Received",
      counts.received,
      "#conversations?filter=conversation.message-received",
    ],
    ["Allowed", counts.allowed, "#conversations?filter=firewall.allowed"],
    ["Blocked", counts.blocked, "#conversations?filter=firewall.blocked"],
    [
      "Inference runs",
      counts.inferred,
      "#conversations?filter=monitoring.type-inference-run",
    ],
    ["Alerts", counts.alerts, "#alerts"],
  ];
  return (
    heading("Overview", name) +
    `
 <div class="counters">${indicators.map(([label, count, url]) => `<a href="${url}">${label}<b>${formatNumber(count)}</b></a>`).join("")}</div>
 <div class="revision"><a href="#configuration">Configuration ↗</a> ${escapeHTML(revision(config))}</div>
 <section class="telemetry">
  <h2>OpenTelemetry</h2>
  <p class="detail">${plural(telemetry.traces, "span")} · ${plural(telemetry.metrics, "metric point")} since receiver start ·
  ${telemetry.lastReceived ? "Last received " + stamp(telemetry.lastReceived) : "No data received"}</p>
  <div class="columns">
   <div><h3>Spans</h3>${table(
     ["Name", "Count", "Mean (ms)"],
     telemetry.spans.map((s) => [
       escapeHTML(s.name),
       formatNumber(s.count),
       formatNumber(s.meanMs),
     ]),
     "No spans received.",
   )}</div>
   <div><h3>Latest measurements</h3>${table(
     ["Metric", "Value", "Unit"],
     telemetry.measurements.map((m) => [
       escapeHTML(m.name),
       formatNumber(m.value),
       escapeHTML(m.unit),
     ]),
     "No measurements received.",
   )}</div>
  </div>
 </section>`
  );
}
function revision(config) {
  const parts = [
    config.revision === null
      ? "No revision recorded"
      : config.status + " revision " + config.revision,
  ];
  if (config.serving != null) parts.push("Serving revision " + config.serving);
  if (config.reloadFailure) parts.push("Reload failed");
  return parts.join(" · ");
}
function configuration({ config }) {
  return (
    heading("Configuration", revision(config)) +
    `
 <section class="files">
 ${config.reloadFailure ? `<details><summary>Reload failure details</summary><pre>${escapeHTML(config.reloadFailure)}</pre></details>` : ""}

 ${["Norms", "Signatures", "Rules"]
   .map((label) => {
     const files = config[label.toLowerCase()];
     return `<h2>${label}</h2>${files.map((file) => `<details><summary>${escapeHTML(file.name)}</summary><pre>${escapeHTML(file.text)}</pre></details>`).join("") || '<p class="noData">No files recorded.</p>'}`;
   })
   .join("")}
 <h2>Observed message types</h2>
 ${table(
   ["Source", "Norm", "Type", "Count", "Latest message"],
   config.observed.map((t) => [
     escapeHTML(t.source),
     escapeHTML(t.norm),
     escapeHTML(t.kind),
     formatNumber(t.count),
     `<a href="${path("conversations", { id: t.conversation_id, event: t.event })}">${escapeHTML(t.conversation_id)} ↗</a>`,
   ]),
   "No types recorded.",
 )}
 <h2>Revision history</h2>
 ${table(
   ["Revision", "Parent", "Published", "Note"],
   config.history.map((r) => [
     escapeHTML(r.revision),
     escapeHTML(r.parent ?? "—"),
     stamp(r.timestamp),
     escapeHTML(r.note ?? ""),
   ]),
   "No revisions recorded.",
 )}
 </section>`
  );
}
function pagination(next) {
  const newest = params.has("before")
    ? `<a href="${path(view, { before: null })}">← Newest</a>`
    : "";
  const older = next
    ? `<a href="${path(view, { before: next })}">Older →</a>`
    : "";
  return `<div class="tools between">${newest}${older}</div>`;
}
function conversations({ items, next }) {
  const q = params.get("q") || "";
  return (
    heading("Conversations", items.length + " shown") +
    `
 <form class="filters" role="search">
  <label>Search<input type="search" name="q" placeholder="Message, client, type or ID" value="${escapeHTML(q)}"></label>
  <label>Event<select name="filter"><option value="">All events</option>${Object.entries(
    filters,
  )
    .map(
      ([value, label]) =>
        `<option value="${value}" ${params.get("filter") === value ? "selected" : ""}>${label}</option>`,
    )
    .join("")}</select></label>
  <button>Search</button><button type="reset" id="reset">Reset</button>
 </form>
 ${table(
   [
     "Conversation",
     "First message",
     "Received",
     "Blocked",
     "Inference runs",
     "Alerts",
     "Last event",
   ],
   items.map((c) => [
     `<a href="${path(view, { id: c.id })}">${escapeHTML(c.id)}</a><div class="detail">${escapeHTML(c.client || "")}</div>`,
     formatText(c.preview || "", q),
     c.count,
     c.blocked,
     c.inferred,
     c.alerts,
     stamp(c.last),
   ]),
   q || params.has("filter")
     ? "No matches. Change the search or reset the filters."
     : "No conversations recorded.",
 )}
 ${pagination(next)}`
  );
}
function alerts({ items, next }) {
  return (
    heading("Alerts", items.length + " shown") +
    table(
      ["Signature", "Reason", "Conversation", "Message ID", "Recorded"],
      items.map((a) => [
        escapeHTML(a.signature),
        escapeHTML(a.reason),
        `<a href="${path(view, { id: a.conversationId, event: a.position })}">${escapeHTML(a.conversationId)} ↗</a>`,
        escapeHTML(a.msgId ?? "—"),
        stamp(a.timestamp),
      ]),
      "No alerts recorded.",
    ) +
    pagination(next)
  );
}

let controller;
async function render() {
  controller?.abort();
  controller = new AbortController();
  const { signal } = controller;
  const [tab, query] = location.hash.slice(1).split("?");
  view = Object.hasOwn(pages, tab) ? tab : "overview";
  params = new URLSearchParams(query);
  const detail = ["conversations", "alerts"].includes(view) && params.has("id");
  listLinks[view] = listUrl();
  $("nav").innerHTML = Object.entries(pages)
    .map(
      ([key, p]) =>
        `<a href="${listLinks[key] || "#" + key}" ${view === key ? 'aria-current="page"' : ""}>${icon(p.icon)}${p.title}</a>`,
    )
    .join("");
  document.title =
    (detail ? params.get("id") : pages[view].title) + " · Social Harness";
  const endpoint = detail
    ? "conversation"
    : view === "configuration"
      ? "overview"
      : view;
  const args = new URLSearchParams();
  if (view === "configuration") args.set("types", "1");
  if (detail) args.set("id", params.get("id"));
  else {
    if (params.has("q")) args.set("q", params.get("q"));
    if (Object.hasOwn(filters, params.get("filter")))
      args.set("event", params.get("filter"));
    if (params.has("before")) args.set("before", params.get("before"));
  }
  main.setAttribute("aria-busy", "true");
  hideToolHint();
  tx = null;
  points = [];
  drag = null;
  main.textContent = "Loading…";
  try {
    const response = await fetch("/api/" + endpoint + "?" + args, { signal });
    if (!response.ok)
      throw new Error(
        response.status === 404
          ? "Conversation unavailable."
          : "Request failed (" + response.status + ").",
      );
    const data = await response.json();
    if (signal.aborted) return;
    main.innerHTML = detail
      ? conversation(data)
      : { overview, configuration, conversations, alerts }[view](data);
    main.focus({ preventScroll: true });
    window.scrollTo(0, 0);
    if (detail) {
      attachRecords(data.events);
      locateMessage();
    }
    $("#feedback").textContent = document.title + " loaded";
  } catch (error) {
    if (signal.aborted) return;
    main.innerHTML =
      heading("Unable to load " + pages[view].title.toLowerCase()) +
      `<p role="alert">${escapeHTML(error.message)} Use Refresh to retry.</p>`;
  } finally {
    if (!signal.aborted) main.removeAttribute("aria-busy");
  }
}
main.addEventListener("submit", (event) => {
  if (!event.target.matches(".filters")) return;
  event.preventDefault();
  const data = Object.fromEntries(new FormData(event.target));
  const url = path("conversations", data, new URLSearchParams());
  if (location.hash === url) render();
  else location.hash = url;
});
main.addEventListener("reset", () => {
  location.hash = "#conversations";
});
$(".skip").addEventListener("click", (e) => {
  e.preventDefault();
  main.focus();
});
$("#refresh").addEventListener("click", render);
window.addEventListener("hashchange", render);
render();

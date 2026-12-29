/** @file Shared navigation, record links and UTC ranges for the operator dashboard. */
const pages = {
  overview: { title: "Overview", icon: "table" },
  alerts: { title: "Alerts", icon: "alerts" },
  conversations: { title: "Conversations", icon: "traces" },
  explore: { title: "Explore", icon: "zoomIn" },
  configuration: { title: "Configuration", icon: "tracks" },
  telemetry: { title: "Telemetry", icon: "pulse" },
};
icons.find = "M20 20l-5-5 M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0";
icons.pulse = "M2 12h5l3-9 4 18 3-9h5";
icons.arrow = "M5 12h14m-6-6 6 6-6 6";
icons.clock = "M12 6v6l4 2M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0";
icons.copy = "M9 9h12v12H9z M4 15H3V3h12v1";
const main = $("main");
const listLinks = {};
const numberFormat = new Intl.NumberFormat("en-US", {
  maximumFractionDigits: 4,
});
const countText = (n) => numberFormat.format(n);
const linkTo = (target, edits = {}) =>
  path(target, edits, new URLSearchParams());
const listUrl = () =>
  path(view, {
    ...withoutReader,
    id: null,
    event: null,
    pick: null,
    part: null,
    pair: null,
  });
const nextQuery = (edits) =>
  path(view, { offset: null, through: null, ...edits });
const rangeFields = ["period", "start", "end", "compare"];
function pickParams(keys, source = params) {
  return Object.fromEntries(
    keys.filter((k) => source.has(k)).map((k) => [k, source.get(k)]),
  );
}
function seeMessages(extra = {}) {
  return linkTo("explore", { ...pickParams(rangeFields), ...extra });
}
function messageUrl(row, edits = {}) {
  return path(view, {
    id: row.id,
    event: row.event,
    msg: null,
    panel: null,
    ...edits,
  });
}
function clientKey(client) {
  if (!client) return null;
  const { clientId, userId, agentId } = client;
  return JSON.stringify({ clientId, userId, agentId });
}
function identity(client) {
  return client
    ? [client.clientId, client.userId, client.agentId]
        .filter((x) => x !== undefined)
        .map(escapeHTML)
        .join(" · ")
    : "—";
}
function clientLink(client) {
  if (!client) return "—";
  const scope =
    view === "explore" || view === "conversations" ? messageQuery() : {};
  return `<a class="clientLink" href="${linkTo("explore", { ...scope, client: clientKey(client) })}">${identity(client)}</a>`;
}
function stamp(value, precision = 0) {
  const iso = new Date(value).toISOString();
  const label =
    iso.slice(0, 10) + " " + iso.slice(11, precision === 3 ? 23 : 19);
  return `<time datetime="${iso}" title="${iso}">${label} UTC</time>`;
}
function shortTime(value, precision = 0) {
  const iso = new Date(value).toISOString();
  return `<time datetime="${iso}" title="${iso}">${iso.slice(5, 10)} <b>${iso.slice(11, precision === 3 ? 23 : 19)}</b></time>`;
}
function duration(ms) {
  if (ms < 0) return "−" + duration(-ms);
  if (ms < 1000) return countText(ms) + " ms";
  if (ms < 60000) return countText(ms / 1000) + " s";
  const minutes = Math.floor(ms / 60000);
  const seconds = (ms % 60000) / 1000;
  const hours = Math.floor(minutes / 60);
  return (
    (hours ? hours + " h " : "") +
    (minutes % 60) +
    " min " +
    (seconds % 1 ? seconds.toFixed(3) : seconds) +
    " s"
  );
}
function heading(title, extra = "", tools = "") {
  return `<div class="headrow"><h1>${escapeHTML(title)}</h1>${extra ? `<span class="overviewStats">${extra}</span>` : ""}${tools}</div>`;
}
function sectionTitle(title, target, label = "View all") {
  return `<div class="sectionTitle"><h2>${escapeHTML(title)}</h2>${target ? `<a href="${target}">${escapeHTML(label)} ${icon("arrow")}</a>` : ""}</div>`;
}
function table(labels, rows, empty, classes = "", preview = 0) {
  if (!rows.length) return `<p class="noData">${escapeHTML(empty)}</p>`;
  const header = labels
    .map((label) => `<th scope="col">${escapeHTML(label)}</th>`)
    .join("");
  const body = rows.map((row, i) => {
    const toggle = preview
      ? `<button class="rowDetails" type="button" aria-label="Details for row ${i + 1}" aria-expanded="false">${icon("down")}</button>`
      : "";
    const cells = row.map(
      (cell, j) =>
        `<td data-label="${escapeHTML(labels[j])}"${preview && j >= preview ? ' class="extraField"' : ""}><div>${cell}</div>${j === 0 ? toggle : ""}</td>`,
    );
    return `<tr>${cells.join("")}</tr>`;
  });
  return `<table class="records ${classes}"><thead><tr>${header}</tr></thead><tbody>${body.join("")}</tbody></table>`;
}
main.addEventListener("click", (event) => {
  const button = event.target.closest(".rowDetails");
  if (button)
    button.setAttribute(
      "aria-expanded",
      String(button.getAttribute("aria-expanded") !== "true"),
    );
});
function selectMenu(name, label, items, value = params.get(name) || "") {
  return `<label>${escapeHTML(label)}<select name="${name}">${items.map(([id, title]) => `<option value="${escapeHTML(id)}"${String(id) === value ? " selected" : ""}>${escapeHTML(title)}</option>`).join("")}</select></label>`;
}
function searchBox(hint) {
  return `<label class="searchBox"><span>Search</span><input type="search" autocomplete="off" name="q" value="${escapeHTML(params.get("q") || "")}" placeholder="${escapeHTML(hint)}"></label>`;
}
function buttons() {
  return '<button type="submit" class="go">Search</button><button type="reset" id="reset">Reset</button>';
}
function typeFilter(t) {
  return { norm: t.norm, kind: t.type };
}
function typeUrl(t) {
  const filters =
    view === "explore" || view === "conversations" ? messageQuery() : {};
  return linkTo("explore", { ...filters, ...typeFilter(t) });
}
function typeLink(t, url) {
  if (
    !t.norm ||
    !t.type ||
    typeof t.norm !== "string" ||
    typeof t.type !== "string"
  )
    return "";
  return `<a class="typeRef" href="${url || typeUrl(t)}">${typeLabel(t)}</a>`;
}
function typeLinks(types) {
  if (!types?.length) return "";
  if (types.length === 1) return typeLink(types[0]);
  return `<details class="typeList"><summary>${plural(types.length, "type")}</summary>${types.map((t) => typeLink(t)).join("")}</details>`;
}
function senderLabel(sender) {
  return sender
    ? `<span class="speaker ${sender === "server" ? "server" : "client"}">${sender === "server" ? "Server" : "Client"}</span>`
    : "—";
}
const resultLabels = {
  "firewall.allowed": "Allowed",
  "firewall.blocked": "Blocked",
};
function resultLabel(type) {
  return type
    ? `<span class="result ${type === "firewall.blocked" ? "blocked" : ""}">${resultLabels[type] || escapeHTML(type)}</span>`
    : '<span class="muted">No result</span>';
}
function structuredText({ norm, type, ...fields }, includeType = false) {
  const values = Object.entries(fields).map(
    ([k, v]) => k + " = " + JSON.stringify(v),
  );
  if (includeType || !values.length) values.unshift([norm, type].join(" / "));
  return values.join(" · ");
}
function textPreview(item, q = "", limit = 145) {
  const body = item.structured ? structuredText(item.structured) : item.body;
  if (!body) return "—";
  const s = body.replace(/\s+/g, " ").trim(),
    index = q ? s.toLowerCase().indexOf(q.toLowerCase()) : 0;
  const near = s.length <= limit ? 0 : Math.max(0, index - 35);
  const boundary = s.lastIndexOf(" ", near);
  const start = boundary > 0 && near - boundary < 25 ? boundary + 1 : near;
  const end = start + limit;
  return (
    ((item.has_prefix && !item.structured) || start ? "…" : "") +
    formatText(s.slice(start, end), q) +
    ((item.shortened && !item.structured) || end < s.length ? "…" : "")
  );
}
function pagination(data, key = "offset") {
  if (!data.total || (data.total <= data.limit && !data.offset)) return "";
  const p = (offset) =>
    path(view, {
      [key]: offset || null,
      through: data.through || params.get("through"),
    });
  return `<div class="pagination">${data.offset ? `<a href="${p(Math.max(0, data.offset - data.limit))}">← Previous</a>` : ""}<span>${countText(data.offset + 1)}–${countText(data.offset + data.items.length)} of ${countText(data.total)}</span>${data.offset + data.items.length < data.total ? `<a href="${p(data.offset + data.limit)}">Next →</a>` : ""}</div>`;
}
function jsonDetails(label, data) {
  return `<details class="source"><summary>${escapeHTML(label)}</summary><pre>${escapeHTML(JSON.stringify(data, null, 2))}</pre></details>`;
}

const periods = {
  "15m": 900000,
  "1h": 3600000,
  "6h": 21600000,
  "24h": 86400000,
  "7d": 604800000,
};
function intervalFor(q, now = Date.now()) {
  if (Object.hasOwn(periods, q.get("period")))
    return { start: now - periods[q.get("period")], end: now };
  return pickParams(["start", "end"], q);
}
function rangeTitle() {
  const { start, end } = intervalFor(params);
  if (Object.hasOwn(periods, params.get("period")))
    return "Last " + escapeHTML(params.get("period"));
  if (!start || !end) return "All time";
  const fmt = (n) =>
    new Date(Number(n)).toISOString().slice(5, 19).replace("T", " ");
  return fmt(start) + " – " + fmt(end) + " UTC";
}
function rangePicker() {
  const { start, end } = intervalFor(params);
  const previous = params.get("compare") === "previous";
  const inputValue = (value) =>
    value ? new Date(Number(value)).toISOString().slice(0, 23) : "";
  const presets = ["", ...Object.keys(periods)]
    .map((p) => {
      const current =
        !params.has("start") && (params.get("period") || "") === p;
      return `<a href="${periodUrl(p, previous)}" data-period="${p}" ${current ? 'aria-current="true"' : ""}>${p || "All time"}</a>`;
    })
    .join("");
  return `<details class="rangePicker"><summary>${icon("clock")} ${rangeTitle()} ${icon("down")}</summary>
    <form class="period" aria-label="Time range">
    <label class="compareRange"><input type="checkbox" name="compare" value="previous"${previous ? " checked" : ""}>Compare with previous period</label>
    <div class="presets">${presets}</div>
    <label>From · UTC<input name="start" type="datetime-local" step="0.001" required value="${inputValue(start)}"></label>
    <label>Until · UTC (exclusive)<input name="end" type="datetime-local" step="0.001" required value="${inputValue(end)}"></label>
    <button class="go">Apply custom range</button></form></details>`;
}
function periodUrl(period, compare) {
  return nextQuery({
    start: null,
    end: null,
    period,
    compare: period && compare ? "previous" : null,
  });
}
function go(url) {
  if (location.hash === url) render();
  else location.hash = url;
}
document.addEventListener("click", (e) => {
  const open = $(".rangePicker[open], .moreNav[open]");
  if (open && !open.contains(e.target)) open.open = false;
});
document.addEventListener("keydown", (e) => {
  const picker = $(".rangePicker[open], .moreNav[open]");
  if (e.key === "Escape" && picker) {
    picker.open = false;
    picker.querySelector("summary").focus();
  }
});
main.addEventListener("input", (e) => {
  const form = e.target.form;
  if (!form?.matches(".period")) return;
  form.elements.end.setCustomValidity("");
  if (e.target.name === "compare")
    for (const link of form.querySelectorAll("[data-period]"))
      link.href = periodUrl(link.dataset.period, e.target.checked);
});
main.addEventListener("input", (e) => {
  const form = e.target.closest("form.filters");
  if (!form) return;
  const search = form.elements.q;
  const pending =
    search.value.trim() !== search.defaultValue ||
    [...form.querySelectorAll("select")].some(
      (field) => !field.selectedOptions[0]?.defaultSelected,
    );
  form.classList.toggle("pending", pending);
  form.querySelector(".go").textContent = pending ? "Apply filters" : "Search";
  const count = $(".overviewStats");
  if (count) count.classList.toggle("pending", pending);
});
main.addEventListener("submit", (e) => {
  const form = e.target;
  if (!form.matches(".period,.filters")) return;
  e.preventDefault();
  const data = Object.fromEntries(new FormData(form));
  if (form.matches(".period")) {
    const start = Date.parse(data.start + "Z"),
      end = Date.parse(data.end + "Z");
    if (!(end > start)) {
      form.elements.end.setCustomValidity(
        "Choose an end time after the start.",
      );
      form.reportValidity();
      return;
    }
    return go(
      nextQuery({ start, end, period: null, compare: data.compare || null }),
    );
  }
  if (data.q !== undefined) data.q = data.q.trim();
  go(nextQuery(data));
});
main.addEventListener("reset", (e) => {
  if (e.target.matches(".filters")) {
    e.preventDefault();
    go(
      linkTo(view, {
        group: params.get("group"),
        ...pickParams([...rangeFields, "pin", "pinAt"]),
      }),
    );
  }
});

function agentFields(c) {
  if (!c) return [];
  return [
    ["Client ID", c.clientId],
    ["User ID", c.userId],
    ["Agent ID", c.agentId],
  ]
    .filter(([, v]) => v != null)
    .map(([k, v]) => [k, escapeHTML(v)]);
}

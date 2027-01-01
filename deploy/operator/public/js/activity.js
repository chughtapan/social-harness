/** @file Links activity totals, time buckets and recent exchanges to the recorded messages. */
const INDICATORS = [
  ["Conversations", "conversations", "investigate"],
  ["Messages received", "received", "investigate", { group: "messages" }],
  [
    "Blocked",
    "blocked",
    "investigate",
    { group: "messages", result: "firewall.blocked" },
  ],
  ["Alerts", "alerts", "alerts"],
];
const BREAKDOWN = [
  ["Client Agents", "clients", "investigate", { group: "clients" }],
  [
    "Delivered",
    "delivered",
    "investigate",
    { group: "messages", delivery: "yes" },
  ],
  [
    "Allowed",
    "allowed",
    "investigate",
    { group: "messages", result: "firewall.allowed" },
  ],
  [
    "Type checks",
    "runs",
    "investigate",
    { group: "messages", run: "recorded" },
  ],
];
function counters(items, data, before, previous) {
  const temporal = pickParams(RANGE_FIELDS);
  return `<div class="counters">${items
    .map(([label, key, page, filter]) => {
      const url = (range) => linkTo(page, { ...range, ...filter });
      const delta = before ? data[key] - before[key] : 0;
      const earlier = before
        ? `<a class="prior" href="${url(previous)}" title="${label} in the previous period">
      <span>${countText(before[key])} prior</span><span>${delta > 0 ? "+" : ""}${countText(delta)}</span></a>`
        : "";
      return `<div><a href="${url(temporal)}">${label}<b>${countText(data[key])}</b></a>${earlier}</div>`;
    })
    .join("")}</div>`;
}
function comparePeriod(before, previous, total) {
  if (!params.has("period") && !params.has("start")) return "";
  const all = `<a href="${periodUrl("", false)}">All time</a>`;
  if (!before) {
    const range = intervalFor(params);
    const enabled = 2 * range.start >= range.end;
    return `<div class="comparison">${enabled ? `<a href="${path(view, { compare: "previous" })}">Compare with previous period</a>` : ""}${all}</div>`;
  }
  const prior = nextQuery({ ...previous, period: null, compare: null });
  const delta = total - before.total;
  const change = delta
    ? `Change ${delta > 0 ? "+" : ""}${countText(delta)}`
    : "No change";
  const counts =
    total == null
      ? ""
      : `<b>Selected ${countText(total)} · Prior ${countText(before.total)} · ${change}</b>`;
  return `<div class="comparison">${counts}<span>Previous period · <a href="${prior}">${stamp(previous.start)} – ${stamp(previous.end)}</a></span>
  <a href="${path(view, { compare: null })}">End comparison</a>${all}</div>`;
}
function timelineBuckets({ scale, bins }) {
  const { high, low, step } = scale;
  if (!high || low === null) return [];
  const values = Array.from(
    { length: Math.ceil((high - low) / step) },
    (_, i) => ({
      start: low + i * step,
      end: Math.min(high, low + (i + 1) * step),
      client: 0,
      server: 0,
      blocked: 0,
      alerts: 0,
    }),
  );
  for (const { bin, lane, n } of bins || []) values[bin][lane] = n;
  return values;
}
function tickLabel(value, span) {
  const raw = new Date(value).toISOString();
  if (span > 7 * 86400000) return raw.slice(0, 10);
  if (span > 86400000) return raw.slice(5, 16).replace("T", " ");
  return raw.slice(11, span < 60000 ? 23 : span > 3_600_000 ? 16 : 19);
}
function bucketText(b) {
  const start = new Date(b.start).toISOString().replace("T", " ").slice(0, 23);
  return `${start} UTC · ${b.client} client · ${b.server} server · ${b.blocked} blocked · ${plural(b.alerts, "alert")}`;
}
function histogram(data) {
  const values = timelineBuckets(data);
  if (!values.length || !data.bins) {
    return '<p class="noData">No messages or alerts in this interval.</p>';
  }
  const max = Math.max(1, ...values.map((b) => b.client + b.server));
  const span = data.scale.high - data.scale.low;
  const legend = [
    ["client", "Client"],
    ["server", "Server"],
    ["blocked", "Blocked"],
    ["alerts", "Alert"],
  ];
  const active = values.findLastIndex((b) => b.client + b.server + b.alerts);
  const ticks = Array.from({ length: 5 }, (_, i) =>
    tickLabel(Math.round(data.scale.low + (span * i) / 4), span),
  );
  return `<section class="chart" aria-label="Recorded activity">
    <div class="chartHeading"><h2>Messages over time</h2>
      <div class="legend">${legend.map(([k, t]) => `<span class="key ${k}">${t}</span>`).join("")}</div>
    </div>
    <div class="chartStats" role="status" id="slice">${stamp(data.scale.low)} – ${stamp(data.scale.high - 1)}</div>
    <div class="plot"><div class="axis"><span>${countText(max)}</span><span>0</span></div>
    <div class="bars" aria-label="Time intervals" title="Select or drag to filter">${values
      .map(
        (
          b,
          i,
        ) => `<button type="button" tabindex="${i === active ? 0 : -1}" data-bin="${i}" aria-label="${escapeHTML(bucketText(b))}">
    ${b.alerts ? '<i class="marker alertMark"></i>' : ""}${b.blocked ? '<i class="marker blockMark"></i>' : ""}
    ${["client", "server"].map((k) => (b[k] ? `<i class="bar ${k}" style="height:${(b[k] * 100) / max}%"></i>` : "")).join("")}</button>`,
      )
      .join("")}</div></div>
    <div class="ticks">${ticks.map((t) => `<span>${t}</span>`).join("")}</div></section>`;
}
function connectHistogram(data) {
  const bars = $(".bars");
  if (!bars) return;
  const values = timelineBuckets(data);
  const keys = [...bars.children];
  const hint = $("#slice");
  const base = hint.innerHTML;
  let start = null;
  const index = (x) =>
    limit(
      Math.floor(
        ((x - bars.getBoundingClientRect().left) / bars.clientWidth) *
          values.length,
      ),
      0,
      values.length - 1,
    );
  const paint = (i) => {
    const from = Math.min(start ?? i, i);
    const to = Math.max(start ?? i, i);
    keys.forEach((el, j) =>
      el.classList.toggle("hovered", j >= from && j <= to),
    );
    if (i < 0) {
      hint.innerHTML = base;
    } else if (from === to) {
      hint.textContent = bucketText(values[i]);
    } else {
      hint.innerHTML = `${stamp(values[from].start)} – ${stamp(values[to].end - 1)}`;
    }
  };
  const select = (i) =>
    go(
      nextQuery({
        start: values[Math.min(start ?? i, i)].start,
        end: values[Math.max(start ?? i, i)].end,
        period: null,
      }),
    );
  bars.onpointerdown = (e) => {
    if (e.button !== 0) return;
    bars.setPointerCapture(e.pointerId);
    start = index(e.clientX);
    paint(start);
  };
  bars.onpointermove = (e) => paint(index(e.clientX));
  bars.onpointerleave = () => {
    if (start === null) paint(-1);
  };
  bars.onpointerup = (e) => {
    if (start !== null) select(index(e.clientX));
    start = null;
  };
  bars.onpointercancel = () => {
    start = null;
    paint(-1);
  };
  bars.onclick = (e) => {
    if (e.detail === 0) select(Number(e.target.closest("button").dataset.bin));
  };
  bars.onfocusin = (e) => paint(Number(e.target.dataset.bin));
  bars.onfocusout = () => paint(-1);
  bars.onkeydown = (e) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    const i = Number(e.target.dataset.bin);
    const n =
      e.key === "Home"
        ? 0
        : e.key === "End"
          ? keys.length - 1
          : limit(i + (e.key === "ArrowLeft" ? -1 : 1), 0, keys.length - 1);
    keys[i].tabIndex = -1;
    keys[n].tabIndex = 0;
    keys[n].focus();
  };
}
function recentMessages(rows) {
  return (
    rows
      .map((r) => {
        const url = messageResults({
          ...pickParams(RANGE_FIELDS),
          id: r.id,
          event: r.event,
        });
        const decision =
          r.result === "firewall.allowed" ? "" : resultLabel(r.result);
        return `<a class="recentMessage" href="${url}"><span>${senderLabel(r.sender)}${decision}</span><span>${textPreview(r, "", 112)}</span>${shortTime(r.ms)}</a>`;
      })
      .join("") || '<p class="noData">No messages in this interval.</p>'
  );
}
function overview(data, before, previous) {
  return (
    heading(
      "Overview",
      data.latest ? `Last activity ${stamp(data.latest)}` : "",
      rangePicker(),
    ) +
    comparePeriod(before, previous) +
    counters(INDICATORS, data, before, previous) +
    `<details class="breakdown"><summary>${icon("down")} Activity details</summary>${counters(BREAKDOWN, data, before, previous)}<a class="quietLink" href="${linkTo("investigate", { ...pickParams(RANGE_FIELDS), group: "types" })}">Message types ${icon("arrow")}</a></details>` +
    (!data.bins
      ? `<p class="noData">No messages or alerts recorded in this interval. ${params.has("period") || params.has("start") ? '<a href="#overview">Show all time</a>' : ""}</p>`
      : histogram(data) +
        `<div class="overviewGrid"><section>${sectionTitle("Recent alerts", linkTo("alerts", pickParams(RANGE_FIELDS)), "All alerts")}
     ${data.raised.length ? data.raised.map(alertPreview).join("") : '<p class="noData">No alerts recorded in this interval.</p>'}</section>
     <section>${sectionTitle("Latest messages", messageResults(pickParams(RANGE_FIELDS)), "All messages")}
    ${recentMessages(data.recent)}</section></div>`)
  );
}

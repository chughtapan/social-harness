/** @file Synchronizes the timeline, selected message, speaker filters and text search. */
let current = 0,
  points = [],
  tx = null,
  drag = null,
  skipClick = false;
const compact = () => matchMedia("(max-width: 850px)").matches;
const narrowReader = () => matchMedia("(max-width: 970px)").matches;
const txAll = (s, base = document) => [...base.querySelectorAll(s)];
let logs = [],
  clocks = [],
  positions = [];

function timing(i, pos) {
  const [s, n, r, role] = logs[i][pos],
    [epoch, times] = clocks[i];
  const at = times[pos] - epoch;
  return { i, s, n, r, role, start: at, stop: at, at, epoch };
}
function mmss(ms, digits = 0) {
  const t = Math.round(ms / 10 ** (3 - digits)) * 10 ** (3 - digits);
  return (
    Math.floor(t / 60000) +
    ":" +
    pad(Math.floor(t / 1000) % 60) +
    (digits
      ? "." +
        String(t % 1000)
          .padStart(3, "0")
          .slice(0, digits)
      : "")
  );
}
const utcStamp = (t, ms, digits = 0) =>
  new Date(t.epoch + ms).toISOString().slice(11, digits ? 20 + digits : 19);
function timeLabel(t, utc = false, digits = 0) {
  const fmt = (x) => (utc ? utcStamp(t, x, digits) : mmss(x, digits));
  return fmt(t.at);
}
function timeDetail(t) {
  const date = new Date(t.epoch + t.at).toISOString().slice(0, 10);
  return "Recorded · " + date + " " + timeLabel(t, true, 3) + " UTC";
}
function stampMarkup(i, pos, m) {
  const t = timing(i, pos);
  return `<small title="${timeDetail(t)}"><a data-jump="${m}" href="${path(view, selectionFor(m))}">M${m}</a> · <span class="stamp">${timeLabel(t)}</span></small>`;
}
function timeline(i, important, trace) {
  if (!positions[i].length) return "";
  const dots = positions[i]
    .map((pos, k) => {
      const t = timing(i, pos),
        m = k + 1,
        key = important[k];
      const label = escapeHTML(
        "M" +
          m +
          " · " +
          who[t.role] +
          " · Conversation " +
          t.s +
          " · " +
          timeDetail(t) +
          (key ? " · " + key : ""),
      );
      return `<button type="button" class="node ${t.role}${key ? " hot" : ""}" data-jump="${m}" data-sid="${t.s}" aria-label="${label}" tabindex="-1"${key ? ' data-key="' + escapeHTML(key) + '"' : ""}></button>`;
    })
    .join("");
  return `<section class="timeBox chrono" aria-label="Conversation timeline" data-trace="${i}">
  <div class="txHead">
   <button type="button" id="foldTime" aria-expanded="true" aria-controls="timeGrid">${icon("down")}<span>Timeline</span><small>${plural(trace.messages.length, "message")} · ${plural(trace.events.length, "event")}</small></button>
   <div class="txSettings">
    <label class="rowControl" hidden>Height <select id="laneCount" aria-label="Conversation track height"><option value="3">3 rows</option><option value="5">5 rows</option><option value="8">8 rows</option></select></label>
    <button type="button" id="tracks" aria-expanded="false" aria-controls="txPicker" class="timeTool" aria-label="Tracks · Filter conversations and speakers">${icon("tracks")}</button>
    <div class="txZoom">
     <button type="button" id="zoomOut" class="timeTool" aria-label="Zoom out (S)">${icon("zoomOut")}</button>
     <button type="button" id="zoomIn" class="timeTool" aria-label="Zoom in (W)">${icon("zoomIn")}</button>
     <button type="button" id="fit" class="timeTool" aria-label="Fit all">${icon("fitRange")}</button>
    </div>
    <button type="button" id="timingHelp" class="timeTool" aria-expanded="false" aria-controls="txHelp" aria-label="Timeline help (?)">${icon("help")}</button>

   </div>
   <button type="button" id="inspectEvents" aria-controls="timeGrid" aria-describedby="inspectHint">Preview messages</button>
   <span hidden id="inspectHint">Use left and right arrows to preview visible marks, Enter to select or open a group, Escape to dismiss.</span>
  </div>
  <span class="sr" id="currentMessageStatus" role="status" aria-atomic="true"></span>
  <div id="timeGrid">
   <div class="txRow navigator">
    <div class="txTitle"><span id="overviewLabel">Overview</span>
     <button type="button" id="centerMessage" class="timeTool" hidden>${icon("center")}</button>
    </div>
    <div class="scrubber" title="Drag the window to pan or its edges to zoom. Use arrow keys to pan and + or − to zoom.">
     <div class="overviewMarks" aria-hidden="true"></div><div class="windowBar" role="slider" tabindex="0" aria-label="Visible range in full trace" aria-valuemin="0" aria-valuemax="100" aria-keyshortcuts="ArrowLeft ArrowRight Home End + -"><i data-edge="start"></i><i data-edge="end"></i></div>
    </div>
   </div>
   <div class="txRow scaleLine"><label class="txTitle txMode" title="Timeline scale"><span id="rangeLabel">Elapsed</span>${icon("down")}<select id="clockMode" aria-label="Timeline scale"><option value="time">Elapsed time</option><option value="utc">UTC</option><option value="order">Message order</option></select></label><div class="surface ruler" title="Drag to zoom into a time range"></div></div>
   <div class="txRow groupRow"><button id="sessions" class="txTitle" aria-expanded="false" aria-controls="txRows">${icon("down")}<span>Conversations</span><b id="sessionTotal"></b></button><div class="surface groupBands"></div></div>
   <div id="txRows" role="region" aria-label="Conversation tracks" tabindex="0" hidden></div>
   <div class="speakerRows">
    <div class="txRow" data-speaker="u"><label class="txTitle"><input type="checkbox" data-role="u" checked>Client</label><div class="surface"></div></div>
    <div class="txRow" data-speaker="a"><label class="txTitle"><input type="checkbox" data-role="a" checked>Server</label><div class="surface"></div></div>
   </div>
   <div class="txRow">
    <button class="txTitle" id="eventToggle" aria-controls="eventList" aria-expanded="${params.get("panel") === "events"}">${icon("down")}Events <span id="eventCount"></span></button>
    <div id="eventMarks" role="group" aria-label="Events on the timeline"></div>
   </div>
   <div class="txSelection" hidden></div>
   <div class="txBucket" hidden>${dots}</div>
  </div>
  <div class="txFloat" id="txPicker" hidden></div>
  <div class="txFloat" id="txHelp" role="region" tabindex="0" aria-label="How timing works" hidden>
    <b>Reading the timeline</b>
    <p><b>Dot</b> · A message with a linked alert. A dot on a number means the group includes one.</p>
    <p><b>Number</b> · These messages overlap at this zoom level. Select the number to choose a message.</p>
    <p>The overview shows the entire trace. Drag across the full overview to zoom. Drag the frame to pan, or either edge to resize. Fit all restores the full range and keeps the filters. With the frame focused, use left and right arrows to pan, + and − to zoom, or 0 to fit.</p>
    <p>Expand Conversations to see separate tracks. C1 means Conversation 1. Expand a track to see its speakers. Use Tracks to filter both panes.</p>
    <p>${deployment.mode === "shadow" ? "Times are recorded on the shadow copy." : "Message marks use the time of the message event."} Elapsed time starts at the earliest event. Switch the ruler to UTC or message order.</p>
    <p>Choose an event to see its stored position and message. Close marks share a number. In message order, linked events sit with their message. Select a time difference in the event list to set a new reference.</p>
    <p>Drag to zoom or Shift-drag to pan. W and S zoom, A and D pan. F fits the current conversation. Choose Preview messages after Help. Left and right preview visible marks in message order. Home and End jump to the first and last. Enter selects a message or opens a group. In a group, use up and down, then Enter. Escape closes the card, then returns to Preview messages. Use left and right to move between conversation bands. Outside the timeline, arrows step through messages.</p>
  </div>
  <div class="txFloat" id="txList" hidden></div>
  <div class="peek" hidden></div>
 </section>`;
}

const limit = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const pc = (x) => (100 * x).toFixed(5) + "%";
const localX = (v) => (v - tx.left) / tx.span;
const inRange = (a, b) => b >= tx.left && a <= tx.left + tx.span;
const visiblePoint = (t) => tx.selected.has(t.s) && tx.roles.has(t.role);
const isOrder = () => tx.mode === "order";
const minSpan = () => (isOrder() ? 3 : 1);
const shownAt = (t) => (isOrder() ? t.m - 0.5 : t.at);
function bounds(ts) {
  return isOrder()
    ? [Math.min(...ts.map((t) => t.m)) - 1, Math.max(...ts.map((t) => t.m))]
    : [Math.min(...ts.map((t) => t.start)), Math.max(...ts.map((t) => t.stop))];
}
function setBounds() {
  tx.total = isOrder() ? tx.data.length : tx.duration;
  tx.left = 0;
  tx.span = tx.total;
}
function clockPosition(t) {
  return isOrder()
    ? "M" + t.m
    : timeLabel(
        t,
        tx.mode === "utc",
        tx.span < 1000 ? 3 : tx.span <= 45000 ? 1 : 0,
      );
}
function txInit(trace) {
  tx = null;
  drag = null;
  skipClick = false;
  const shell = $(".chrono");
  if (!shell || !points.length) return;
  const i = +shell.dataset.trace;
  const data = points.map((el, k) => ({
    ...timing(i, positions[i][k]),
    m: k + 1,
    el,
    key: el.dataset.key,
    messagePosition: trace.messages[k].messageEvent.position,
  }));
  const groups = new Map();
  for (const t of data) {
    if (!groups.has(t.s)) groups.set(t.s, []);
    groups.get(t.s).push(t);
  }
  shell.classList.toggle("single", groups.size === 1);
  tx = {
    i,
    shell,
    data,
    trace,
    ...eventTrack(trace, data),
    groups,
    selected: new Set(groups.keys()),
    roles: new Set(["u", "a"]),
    mode: "time",
    opened: new Set(),
    expanded: false,
  };
  if (trace.events.every((e) => e.timestamp === data[0].epoch))
    tx.mode = "order";
  tx.defaultMode = $("#clockMode").value = tx.mode;
  setBounds();
  renderTracks();
  updatePlot();
}
function renderTracks() {
  const host = $("#txRows");
  host.hidden = !tx.expanded;
  $(".rowControl").hidden = !tx.expanded;

  $(".speakerRows").hidden = tx.expanded;
  $("#sessions").setAttribute("aria-expanded", String(tx.expanded));
  if (!tx.expanded) {
    host.innerHTML = "";
    return;
  }
  const y = host.scrollTop;
  host.innerHTML = Array.from(tx.groups.keys(), (sid) => {
    const open = tx.opened.has(sid),
      on = tx.selected.has(sid);
    return `<div class="txChannel" data-channel="${sid}">
    <div class="txRow">
     <div class="txTitle">
      <button class="twist" data-expand="${sid}" aria-expanded="${open}" aria-label="Speakers for conversation ${sid}">${icon("down")}</button>
      <label class="trackCheck"><input type="checkbox" data-check="${sid}" aria-label="Show conversation ${sid} in both panes" ${on ? "checked" : ""}>C${sid}</label>
     </div>
     <div class="surface sessionLine"></div>
    </div>
    ${open ? ["u", "a"].map((r) => `<div class="txRow nested" data-sub="${r}"><div class="txTitle">C${sid} · ${who[r]}</div><div class="surface subLine"></div></div>`).join("") : ""}
  </div>`;
  }).join("");
  host.scrollTop = y;
}
function messageStamp(t) {
  const utc = tx.mode === "utc";
  return timeLabel(t, utc, 3) + (utc ? " UTC" : "");
}
function stampRows() {
  for (const el of txAll(".paper .message[data-m]")) {
    const t = tx.data[+el.dataset.m - 1];
    el.querySelector(".stamp").textContent = messageStamp(t);
  }
}
function space(a, b, pixels) {
  const lo = limit(localX(a), 0, 1),
    hi = limit(localX(b), 0, 1);
  return "left:" + pc(lo) + ";width:max(" + pixels + "px," + pc(hi - lo) + ")";
}
function txAxis(w) {
  const axis = $(".ruler");
  const at = tx.left,
    until = at + tx.span;
  const order = isOrder(),
    utc = tx.mode === "utc",
    origin = utc ? tx.data[0].epoch : 0;
  const min = ((utc ? 98 : order ? 51 : 70) * tx.span) / w;
  const steps = order
    ? [1, 2, 5, 10, 20, 50, 100, 200]
    : [
        1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 15000,
        30000, 60000, 120000, 300000, 600000, 1200000,
      ];
  const step = steps.find((x) => x >= min) || Math.ceil(min);
  const formatted = (v) =>
    order
      ? "M" + limit(Math.floor(v) + 1, 1, tx.total)
      : utc
        ? utcStamp(tx.data[0], v, tx.span < 1000 ? 3 : step < 1000 ? 1 : 0)
        : mmss(v, tx.span < 1000 ? 3 : step < 1000 ? 1 : 0);
  const ends = [formatted(at), formatted(order ? until - 0.00001 : until)];
  // Endpoints are flush with the edge. Interior labels are centered on their ticks.
  const edge = Math.max(...ends.map((label) => label.length)) * 12 + 8;
  const k = order ? 0.5 : -origin;
  let v = Math.ceil((at - k) / step) * step + k;
  const lines = [];
  const individual = order && step === 1;
  axis.classList.toggle("individual", individual);
  for (; v < until || (individual && v === until); v += step) {
    const x = localX(v);
    if (individual) {
      const lo = 16 / w,
        hi = 1 - lo;
      lines.push(
        `<span style="left:${pc(limit(x, lo, hi))}">${formatted(v)}</span>`,
      );
      continue;
    }
    if (ends.includes(formatted(v)) || Math.min(x, 1 - x) * w < edge) continue;
    lines.push(`<span style="left:${pc(x)}">${formatted(v)}</span>`);
  }
  axis.innerHTML = individual
    ? lines.join("")
    : `<span>${ends[0]}</span>${lines.join("")}<span>${ends[1]}</span>`;
  $("#rangeLabel").textContent = order ? "Message #" : utc ? "UTC" : "Elapsed";
}
function sessionSegments() {
  const data = tx.data.filter((t) => tx.selected.has(t.s));
  const segments = [];
  for (const t of data) {
    if (segments.at(-1)?.s !== t.s) segments.push({ s: t.s, events: [] });
    segments.at(-1).events.push(t);
  }
  return segments.map((v) => {
    const [a, b] = bounds(v.events);
    return { ...v, a, b };
  });
}
function drawSessions(w) {
  const bar = $(".groupBands");
  const groups = [];
  for (const part of sessionSegments().sort((a, b) => a.a - b.a)) {
    const { s, a, b } = part;
    if (!inRange(a, b)) continue;
    const prev = groups.at(-1);
    const near = prev && ((a - prev.a) * w) / tx.span < 15;
    if (prev && (near || a < prev.b)) {
      prev.b = Math.max(prev.b, b);
      if (!prev.sids.includes(s)) prev.sids.push(s);
    } else groups.push({ a, b, sids: [s] });
  }
  bar.innerHTML = groups
    .map(({ a, b, sids }) => {
      const width = (limit(localX(b), 0, 1) - limit(localX(a), 0, 1)) * w;
      const many = sids.length > 1;
      const name = many
        ? sids.length + " grouped conversations"
        : "Conversation " + sids[0];
      const label =
        width > (many ? 180 : 117)
          ? name
          : width > 24
            ? many
              ? "×" + sids.length
              : "C" + sids[0]
            : "";
      return `<button type="button" class="txBand ${many ? "overlap" : ""}" style="${space(a, b, 7)}" data-sessions="${sids.join(",")}" title="${many ? "Choose from " : "Zoom to "}${name}" aria-label="${label && label !== name ? label + " · " : ""}${name}">${label}</button>`;
    })
    .join("");
  const total = tx.groups.size;
  $("#sessionTotal").textContent =
    tx.selected.size === total ? total : tx.selected.size + "/" + total;

  for (const el of txAll(".txChannel")) {
    const sid = +el.dataset.channel,
      ts = tx.groups.get(sid);
    const on = tx.selected.has(sid);
    el.classList.toggle("off", !on);
    const box = el.querySelector("[data-check]");
    box.checked = on;
    box.disabled = on && tx.selected.size === 1;
    const [a, b] = bounds(ts);
    const title = "Conversation " + sid + " · M" + ts[0].m + "–M" + ts.at(-1).m;
    const width = (limit(localX(b), 0, 1) - limit(localX(a), 0, 1)) * w;
    const label =
      width > 218
        ? title
        : width > 84
          ? "M" + ts[0].m + "–" + ts.at(-1).m
          : width > 35
            ? "C" + sid
            : "";
    const line = el.querySelector(".sessionLine");
    line.innerHTML = inRange(a, b)
      ? `<button class="sessionSpan" data-focus="${sid}" title="${title}" aria-label="${label || title} · Zoom to conversation ${sid}" style="${space(a, b, 12)}">${label}</button>`
      : `<button class="offscreen" data-focus="${sid}" style="${b < tx.left ? "left" : "right"}:0">${b < tx.left ? "← " : ""}M${ts[0].m}–M${ts.at(-1).m}${b < tx.left ? "" : " →"}</button>`;
    for (const row of txAll("[data-sub]", el)) {
      const r = row.dataset.sub;
      row.hidden = !tx.roles.has(r) || !on;
      if (!row.hidden)
        drawDots(
          row.querySelector(".subLine"),
          ts
            .filter((t) => t.role === r)
            .sort((a, b) => shownAt(a) - shownAt(b)),
          w,
          true,
        );
    }
  }
}
function fitTrackCounts(lane, groups, width) {
  lane.classList.toggle(
    "denseTrack",
    groups.length >= 6 && width < 52 * groups.length,
  );
}
function drawDots(lane, ts, w, mirror = false) {
  const groups = [];
  const diam = compact() ? 24 : 16;
  for (const t of ts) {
    const a = shownAt(t);
    if (!inRange(a, a)) continue;
    const prev = groups.at(-1);
    if (
      prev &&
      (((a - prev.a) * w) / tx.span < diam ||
        (w * localX(a) < diam * 1.6 && w * localX(prev.a) < diam / 2) ||
        ((1 - localX(a)) * w < diam / 2 &&
          (1 - localX(prev.a)) * w < diam * 1.6))
    ) {
      prev.items.push(t);
    } else groups.push({ a, items: [t] });
  }
  fitTrackCounts(lane, groups, w);
  lane.replaceChildren();
  for (const { a, items } of groups) {
    const first = items[0],
      multi = items.length > 1;
    const el = mirror ? document.createElement("button") : first.el;
    el.className = "node " + first.role;
    el.type = "button";
    el.tabIndex = -1;
    el.hidden = false;
    el.dataset.members = items.map((t) => t.m).join(",");
    const key = items.some((t) => t.key);
    el.classList.toggle("marked", key);
    el.classList.toggle("cluster", multi);
    el.classList.toggle(
      "match",
      items.some((t) => hits.includes(t.m - 1)),
    );
    if (mirror) el.dataset.jump = first.m;
    const shown = localX(a),
      at = limit(shown, 0, 1);
    const size = multi ? Math.min(20, diam - 1) : compact() ? 16 : 11;
    el.style.width = size + "px";
    el.style.left = pc(at);
    el.style.transform =
      "translateX(" + limit(-size / 2, -at * w, (1 - at) * w - size) + "px)";
    const n = items.length;
    const title = multi
      ? n +
        " messages · " +
        who[first.role] +
        (items.every((t) => clockPosition(t) === clockPosition(first))
          ? " · " + clockPosition(first)
          : "")
      : "M" +
        first.m +
        " · " +
        who[first.role] +
        " · Conversation " +
        first.s +
        " · " +
        timeDetail(first) +
        (first.key ? " · " + first.key : "");
    el.setAttribute(
      "aria-label",
      title + (key ? " · Alert" : "") + (multi ? " · Open group" : ""),
    );
    el.textContent = multi ? n : "";
    lane.append(el);
  }
}
function setLaneCount(value) {
  $("#laneCount").value = value;
  $("#txRows").style.setProperty("--lanes", value);
  tx.lastSid = 0;
}
function drawOverview() {
  const marks = $(".overviewMarks");
  const fingerprint = [tx.mode, tx.applied].join(":");
  if (marks.dataset.view !== fingerprint) {
    marks.dataset.view = fingerprint;
    marks.innerHTML = tx.data
      .map((t) => {
        const start = shownAt(t);
        return `<i class="${t.role}${visiblePoint(t) ? "" : " dim"}" style="left:${pc(start / tx.total)};width:2px"></i>`;
      })
      .join("");
  }
  const label = (x) =>
    tx.mode === "utc" ? utcStamp(tx.data[0], x, 3) : mmss(x, 3);
  const range = isOrder()
    ? `M${Math.floor(tx.left) + 1} to M${Math.ceil(tx.left + tx.span)}`
    : `${label(tx.left)} to ${label(tx.left + tx.span)} of ${mmss(tx.total, 3)} duration`;
  $(".windowBar").setAttribute("aria-valuetext", range);
  $(".windowBar").title = range + " · Drag to pan, drag edges to zoom";
}
function updatePlot() {
  if (!tx) return;
  const preview = document.activeElement.closest(".node[data-members]")?.dataset
    .jump;
  dismissTip();
  syncSessions();
  deferSave();
  const w = $(".ruler").clientWidth;
  if (!w) {
    paintCursor();
    return;
  }
  txAxis(w);
  drawSessions(w);
  drawEventTrack(w);
  const hold = $(".txBucket");
  for (const p of points) {
    p.hidden = true;
    p.removeAttribute("data-members");
    p.tabIndex = -1;
    hold.append(p);
  }
  for (const row of txAll("[data-speaker]")) {
    const role = row.dataset.speaker,
      on = tx.roles.has(role);
    const input = row.querySelector("input");
    input.checked = on;
    input.disabled = on && tx.roles.size === 1;
    row.classList.toggle("off", !on);
    if (!tx.expanded)
      drawDots(
        row.querySelector(".surface"),
        tx.data
          .filter((t) => visiblePoint(t) && t.role === role)
          .sort((a, b) => shownAt(a) - shownAt(b)),
        w,
      );
  }
  const zoomed = tx.span < tx.total - 0.001;
  const filtered = tx.selected.size !== tx.groups.size || tx.roles.size !== 2;
  drawOverview();
  $("#tracks").classList.toggle("filterOn", filtered);
  $("#tracks").setAttribute(
    "aria-label",
    filtered
      ? `Tracks · ${tx.selected.size} of ${tx.groups.size} conversations, ${tx.roles.size} of 2 speakers`
      : "Tracks · Filter conversations and speakers",
  );
  const thumb = $(".windowBar");
  thumb.style.width = pc(tx.span / tx.total);
  thumb.style.left = pc(tx.left / tx.total);
  thumb.setAttribute(
    "aria-valuenow",
    String(Math.round((100 * tx.left) / (tx.total - tx.span || 1))),
  );
  const focusedTool = document.activeElement.closest(".timeTool");
  $("#zoomOut").disabled = !zoomed;
  $("#zoomIn").disabled = tx.span <= minSpan();
  $("#fit").disabled = !zoomed;
  if (focusedTool?.disabled) {
    const next =
      $("#zoomIn:enabled") || $("#zoomOut:enabled") || $("#timingHelp");
    next.focus({ preventScroll: true });
  }

  paintCursor();
  if (preview) {
    const marks = visibleMarks();
    const next =
      marks.find((el) => el.dataset.members.split(",").includes(preview)) ||
      marks.find((el) => +el.dataset.jump > +preview) ||
      marks.at(-1);
    if (next) next.focus();
    else $("#inspectEvents").focus();
  }
}
function paintCursor() {
  const t = tx?.data[current - 1];
  if (!t) return;
  tx.shell.style.setProperty("--overviewPoint", pc(shownAt(t) / tx.total));
  const at = localX(shownAt(t)),
    inView = at >= 0 && at <= 1,
    visible = visiblePoint(t);
  const precise = tx.span < 1000 ? 3 : tx.span < 60000 ? 1 : 0;
  if (tx.precise !== precise) {
    tx.precise = precise;
    stampRows();
  }
  const status = $("#currentMessageStatus");
  const selection = `Conversation ${t.s}, M${t.m}, ${who[t.role]}, ${messageStamp(t)}`;
  if (status.textContent !== selection) status.textContent = selection;
  const center = $("#centerMessage");
  center.hidden = $("#timeGrid").hidden || (visible && inView);
  center.setAttribute("aria-label", `Center timeline on M${t.m}`);
  tx.shell.style.setProperty("--play", pc(at));
  tx.shell.classList.toggle("inView", visible && inView);
  for (const el of txAll(".chrono [data-members]")) {
    const active = el.dataset.members.split(",").includes(String(current));
    el.classList.toggle("chosen", active);
    if (active) el.setAttribute("aria-current", "location");
    else el.removeAttribute("aria-current");
  }
  for (const el of txAll("[data-sessions]"))
    el.classList.toggle(
      "active",
      el.dataset.sessions.split(",").includes(String(t.s)),
    );
  for (const el of txAll("[data-channel]"))
    el.classList.toggle("active", +el.dataset.channel === t.s);
  const bands = txAll(".groupBands .txBand");
  const stop =
    bands.find((b) => b === document.activeElement) ||
    bands.find((b) => b.classList.contains("active")) ||
    bands[0];
  for (const band of bands) {
    band.tabIndex = band === stop ? 0 : -1;
    band.setAttribute("aria-keyshortcuts", "ArrowLeft ArrowRight Home End");
  }
  const currentRow = $(".txChannel.active"),
    host = $("#txRows");
  if (currentRow && tx.expanded && tx.lastSid !== t.s) {
    const top =
      currentRow.getBoundingClientRect().top - host.getBoundingClientRect().top;
    const height = currentRow.offsetHeight;
    if (top < 0 || top + height > host.clientHeight)
      host.scrollTop += top - Math.max(0, (host.clientHeight - height) / 2);
    tx.lastSid = t.s;
  }
}
function setWindow(left, size) {
  const span = limit(size, Math.min(tx.total, minSpan()), tx.total);
  tx.left = limit(left, 0, tx.total - span);
  tx.span = span;
  updatePlot();
}
function zoomBy(factor, pivot = null) {
  const anchor =
    document.activeElement.closest(".node[data-members]")?.dataset.jump ||
    current;
  const item = tx.data[anchor - 1];
  const x = item ? localX(selectedTime(item)) : 0.5;
  const frac = pivot ?? (x >= 0 && x <= 1 ? x : 0.5);
  const width = tx.span / factor;
  let left = tx.left + frac * (tx.span - width);
  if (pivot === null && !isOrder() && item && x >= 0 && x <= 1) {
    const at = selectedTime(item);
    left =
      item.stop - item.start <= width
        ? limit(left, item.stop - width, item.start)
        : limit(left, at - width, at);
  }
  setWindow(left, width);
}
function followPlot(m, center = false) {
  if (!tx || !tx.data[m - 1]) return;
  const at = selectedTime(tx.data[m - 1]);
  if (center || !inRange(at, at)) setWindow(at - tx.span / 2, tx.span);
  else paintCursor();
}
function fitTracks() {
  const [a, b] = bounds(tx.data.filter((t) => tx.selected.has(t.s)));
  const margin = isOrder() ? 0 : Math.max(80, (b - a) * 0.025);
  setWindow(a - margin, b - a + 2 * margin);
}
function focusSession(sid) {
  const group = tx.groups.get(sid);
  if (!group) return;
  tx.selected.add(sid);
  const [a, b] = bounds(group);
  const margin = isOrder() ? 0 : Math.max(300, (b - a) * 0.035);
  const here = group.find((t) => t.m === current && visiblePoint(t));
  const first = here || group.find(visiblePoint) || group[0];
  if (!here) jumpToMessage(first.m);
  setWindow(a - margin, b - a + 2 * margin);
}

function syncPoint(m) {
  if (!points.length || !points[m - 1]) return;
  current = m;
  const end = $("#endComparison");
  if (end) {
    const messageEvent = tx.trace.messages[m - 1].messageEvent;
    end.href = path(view, {
      ...withoutReader,
      id: messageEvent.conversationId,
      event: messageEvent.position,
      pair: null,
    });
  }
  if ($("#within")) matchPosition();

  const previous = $(".paper .message.isCurrent");
  const selected = $('.paper .message[data-m="' + m + '"]');
  if (previous !== selected) {
    previous?.classList.remove("isCurrent");
    previous?.removeAttribute("aria-current");
    selected?.classList.add("isCurrent");
    selected?.setAttribute("aria-current", "location");
  }
  document.querySelectorAll("[data-jump]").forEach((el) => {
    const on = Number(el.dataset.jump) === m;
    if (on) el.setAttribute("aria-current", "location");
    else el.removeAttribute("aria-current");
  });
  if (tx?.ready) syncEvents(m);
  followPlot(m);
}
function initDesk(trace, selectFirst) {
  points = Array.from(document.querySelectorAll(".node[data-jump]"));
  hits = [];
  current = 0;
  if (!points.length) {
    tx = null;
    return;
  }
  txInit(trace);
  if (selectFirst) syncPoint(1);
}
function reveal(pos, focus = false) {
  const el = $('[data-pos="' + pos + '"]');
  if (!el) {
    if ($(".parallel") && points[pos]) {
      const dest = path(view, {
        ...readingState(),
        ...selectionFor(pos + 1),
        layout: "time",
        reveal: 1,
      });
      queueMicrotask(() => go(dest));
    }
    return;
  }
  if (el.dataset.m) {
    const m = +el.dataset.m;
    ensureSession(m);
  }
  const fold = el.closest("details");
  if (fold) fold.open = true;
  document
    .querySelectorAll(".located")
    .forEach((n) => n.classList.remove("located"));
  el.classList.add("located");
  if (el.dataset.m) syncPoint(+el.dataset.m);
  if (positionEvidence(el)) {
    if (focus) el.focus({ preventScroll: true });
    return;
  }
  const head =
    ($(".readerTools")?.offsetHeight || 0) + ($("header")?.offsetHeight || 0);
  const rect = el.getBoundingClientRect();
  if (rect.top < head || rect.bottom > innerHeight)
    window.scrollBy(0, rect.top - head - 24);
  if (focus) el.focus({ preventScroll: true });
}
function rememberMessage(m) {
  if (current === m) rememberReader();
}
function jumpToMessage(m, remember = true) {
  const frame = $("[data-trace]"),
    i = Number(frame?.dataset.trace);
  const pos = positions[i]?.[m - 1];
  if (pos === undefined) return;
  reveal(pos);
  if (remember) rememberMessage(m);
}
document.addEventListener("click", (e) => {
  if (e.target.closest(".showTurns") && tx) {
    tx.selected = new Set(tx.groups.keys());
    tx.roles = new Set(["a", "u"]);
    updatePlot();
    return;
  }
  const a = e.target.closest("[data-jump]");
  if (a) {
    if ((e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) && a.tagName === "A")
      return;
    e.preventDefault();
    dismissTip();
    jumpToMessage(+a.dataset.jump);
    if (a.matches(".matchCard,.mTag")) {
      $(".paper .message.isCurrent")?.focus({ preventScroll: true });
    }
    return;
  }
  const b = e.target.closest("button");
  if (
    !b &&
    e.target.closest(".message") &&
    !e.target.closest("a,details") &&
    !getSelection()?.toString()
  ) {
    const x = e.target.closest(".message");
    $(".located")?.classList.remove("located");
    x.classList.add("located");
    const m = +x.dataset.m;
    syncPoint(m);
    rememberMessage(m);
  }
  switch (b?.id) {
    case "foldTime": {
      const grid = $("#timeGrid");
      grid.hidden = !grid.hidden;
      b.setAttribute("aria-expanded", String(!grid.hidden));
      b.querySelector("span").textContent = grid.hidden
        ? "Show timeline"
        : "Timeline";
      if (!grid.hidden) {
        updatePlot();
        followPlot(current);
      } else hideMenus();
      break;
    }
  }
});
document.addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.target.matches("input,select,textarea,summary,.resizer")) return;
  if (!points.length || e.target.closest(".log")) return;
  if (e.target.closest(".msgChoices")) {
    const choices = txAll(".msgChoices [data-pick], .msgChoices [data-event]");
    const i = choices.indexOf(e.target);
    const index = {
      ArrowUp: i - 1,
      ArrowDown: i + 1,
      Home: 0,
      End: choices.length - 1,
    }[e.key];
    if (index !== undefined) {
      e.preventDefault();
      const next = choices[limit(index, 0, choices.length - 1)];
      e.target.tabIndex = -1;
      next.tabIndex = 0;
      next.focus();
    }
    return;
  }
  const mark = e.target.closest(".node[data-members],.txBand,.eventMark");
  if (mark && ["Home", "End", "ArrowLeft", "ArrowRight"].includes(e.key)) {
    e.preventDefault();
    const band = mark.matches(".txBand");
    const marks = band
      ? txAll(".groupBands .txBand")
      : mark.matches(".eventMark")
        ? txAll(".eventMark")
        : visibleMarks();
    const i = marks.indexOf(mark);
    const next =
      e.key === "Home"
        ? marks[0]
        : e.key === "End"
          ? marks.at(-1)
          : marks[i + (e.key === "ArrowLeft" ? -1 : 1)];
    if (!next) return;
    if (band || mark.matches(".eventMark")) {
      mark.tabIndex = -1;
      next.tabIndex = 0;
    }
    next.focus();
    return;
  }
  if (["ArrowLeft", "ArrowRight"].includes(e.key)) {
    e.preventDefault();
    stepMessage(e.key === "ArrowLeft" ? -1 : 1);
  }
});
function visibleMarks() {
  return txAll(".chrono .node[data-members]")
    .filter((el) => el.getClientRects().length)
    .sort((a, b) => Number(a.dataset.jump) - Number(b.dataset.jump));
}
function inspectEvents() {
  const selected = tx.data[current - 1];
  const visible = (t) => visiblePoint(t) && inRange(shownAt(t), shownAt(t));
  const target =
    selected && visible(selected)
      ? selected
      : tx.data.find(visible) || tx.data.find(visiblePoint);
  if (!target) return;
  if (tx.expanded && !tx.opened.has(target.s)) {
    tx.opened.add(target.s);
    renderTracks();
    updatePlot();
  }
  if (!visible(target)) followPlot(target.m, true);
  const marks = visibleMarks();
  const dot =
    marks.find((el) =>
      el.dataset.members.split(",").includes(String(target.m)),
    ) || marks[0];
  if (!dot) return;
  dot.focus();
  inspectMark(dot, true);
}
function dismissTip() {
  const tip = $(".peek");
  if (!tip) return;
  clearTimeout(tip.timer);
  tip.ref?.removeAttribute("aria-describedby");
  tip.hidden = true;
  tip.keyboard = false;
  tip.ref = null;
}
function inspectMark(dot, keyboard) {
  dismissTip();
  const tip = $(".peek");
  if (!tip || drag || !dot.dataset.members) return;
  tip.keyboard = keyboard;
  tip.ref = dot;
  tip.timer = setTimeout(
    () => {
      if (
        !dot.isConnected ||
        drag ||
        !dot.matches(keyboard ? ":focus" : ":hover")
      )
        return;
      const items = dot.dataset.members.split(",").map((m) => tx.data[m - 1]);
      const first = items[0],
        multi = items.length > 1;
      const action = "Recorded";
      const row = (label, value) => `<dt>${label}</dt><dd>${value}</dd>`;
      const detail = multi
        ? row("Messages", items.map((t) => "M" + t.m).join(", ")) +
          row("Why grouped", "Marks overlap at this zoom")
        : row("Conversation", first.s) + row("Event", action);
      const timestamp = multi
        ? ""
        : row("Elapsed", timeLabel(first)) +
          row("UTC", timeLabel(first, true, 3));
      const evidence = items.filter((t) => t.key).map((t) => "M" + t.m);
      const key = evidence.length ? row("Alert", evidence.join(", ")) : "";
      const text = previewText(first.m);
      tip.innerHTML = `${keyboard ? '<button class="closePreview" type="button" tabindex="-1" aria-label="Close preview">×</button>' : ""}<div id="messageTip" role="tooltip"><b>${multi ? items.length + " messages" : "M" + first.m} · ${who[first.role]}</b><dl>${detail}${timestamp}${key}</dl>
    <p>${multi ? "Select to choose a message." : excerpt(text, keyboard ? 115 : 170)}</p>${keyboard ? "<small>← → Preview · Enter " + (multi ? "open group" : "select") + " · Esc close</small>" : ""}</div>`;
      const close = tip.querySelector(".closePreview");
      if (close) {
        close.onpointerdown = (e) => e.preventDefault();
        close.onclick = dismissTip;
      }
      tip.hidden = false;
      positionFloat(tip, dot);
      dot.setAttribute("aria-describedby", "messageTip");
    },
    keyboard ? 0 : 240,
  );
}
document.addEventListener("pointerover", (e) => {
  const dot = e.target.closest(".node[data-members]");
  if (
    dot &&
    e.pointerType !== "touch" &&
    !$(".peek")?.keyboard &&
    !$(".txFloat:not([hidden])")
  )
    inspectMark(dot, false);
});
document.addEventListener("focusin", (e) => {
  const choices = $("#txList:not([hidden]) .msgChoices");
  if (
    choices &&
    !e.target.closest("#txList") &&
    !$("#txList").ref?.contains(e.target)
  )
    hideMenus();
  if (e.target.matches(".node[data-members]:focus-visible"))
    inspectMark(e.target, true);
});
for (const event of ["pointerout", "focusout"])
  document.addEventListener(event, (e) => {
    const tip = $(".peek");
    if (e.target === tip?.ref && (event === "focusout" || !tip.keyboard))
      dismissTip();
  });
document.addEventListener(
  "scroll",
  (e) => {
    hideToolHint();
    const tip = $(".peek");
    if (tip?.keyboard && tip.ref === document.activeElement) {
      const track = tip.ref.closest("#txRows");
      const r = tip.ref.getBoundingClientRect();
      const bounds = track?.getBoundingClientRect();
      if (
        r.bottom <= $("header").offsetHeight ||
        r.top >= innerHeight ||
        (bounds && (r.bottom <= bounds.top || r.top >= bounds.bottom))
      )
        dismissTip();
      else if (!tip.hidden) positionFloat(tip, tip.ref);
    } else dismissTip();
    const menu = $(".txFloat:not([hidden])");
    if (menu && !menu.contains(e.target) && menu.ref?.isConnected)
      positionFloat(menu, menu.ref);
  },
  true,
);
window.addEventListener("resize", () => {
  hideMenus();
  updatePlot();
});
function hideToolHint() {
  const hint = $("#toolHint");
  if (hint) hint.hidden = true;
}
function showToolHint(button) {
  const hint = $("#toolHint");
  if (!hint || button.getAttribute("aria-expanded") === "true" || drag) return;
  hint.textContent = button.getAttribute("aria-label");
  hint.hidden = false;
  positionFloat(hint, button);
}
document.addEventListener("pointerover", (e) => {
  const button = e.target.closest(".timeTool");
  if (button && e.pointerType !== "touch") showToolHint(button);
});
document.addEventListener("focusin", (e) => {
  if (e.target.matches(".timeTool")) showToolHint(e.target);
});
for (const event of ["pointerout", "focusout"])
  document.addEventListener(event, (e) => {
    if (e.target.closest(".timeTool")) hideToolHint();
  });
function hideMenus() {
  hideToolHint();
  if (!tx) return;
  txAll(".txFloat").forEach((x) => (x.hidden = true));
  $("#tracks").setAttribute("aria-expanded", "false");
  $("#timingHelp").setAttribute("aria-expanded", "false");
  dismissTip();
}
function positionFloat(el, from) {
  const r = from.getBoundingClientRect(),
    top = $("header").getBoundingClientRect().bottom + 6;
  const below = innerHeight - r.bottom - 14,
    above = r.top - top - 6;
  const up = below < 260 && above > below;
  el.style.maxHeight = Math.min(420, Math.max(120, up ? above : below)) + "px";
  el.style.left =
    limit(
      r.left + r.width / 2 - el.offsetWidth / 2,
      8,
      innerWidth - el.offsetWidth - 8,
    ) + "px";
  el.style.top =
    limit(
      up ? r.top - el.offsetHeight - 6 : r.bottom + 6,
      top,
      innerHeight - el.offsetHeight - 8,
    ) + "px";
}
function pop(id, from, html = null) {
  const el = $("#" + id);
  const close = !el.hidden && el.ref === from;
  hideMenus();
  if (close) return;
  el.ref = from;
  if (html !== null) el.innerHTML = html;
  el.hidden = false;
  if (id !== "txList") from.setAttribute("aria-expanded", "true");
  if (id === "txHelp") el.focus({ preventScroll: true });
  if (id === "txPicker")
    el.querySelector("button[data-restore]")?.focus({ preventScroll: true });
  positionFloat(el, from);
  el.scrollTop = 0;
  if (id === "txList") {
    const choice = el.querySelector(
      'button[data-pick],button[data-focus],button[data-event][tabindex="0"]',
    );
    choice?.focus({ preventScroll: true });
    choice?.scrollIntoView({ block: "nearest" });
  }
}
function trackOptions() {
  const role = (k) =>
    `<label><input type="checkbox" data-role="${k}" ${tx.roles.has(k) ? "checked" : ""} ${tx.roles.size === 1 && tx.roles.has(k) ? "disabled" : ""}>${who[k]}</label>`;
  const conversations = Array.from(tx.groups);
  return `<div class="pickHead"><b>Tracks</b><button data-restore>Show all</button><button id="resetView">Reset view</button></div>
  <div class="trackNote">Conversations and speakers filter both panes.</div>
  <div class="pickRoles">${role("u")}${role("a")}</div>
  <div class="pickHead"><b>Conversations</b>
   <select id="singleTrack" aria-label="Show one conversation">
    <option value="">Show one…</option>
    ${conversations.map(([sid]) => `<option value="${sid}">Conversation ${sid}</option>`).join("")}
   </select>
  </div>
  <div class="pickList">${conversations
    .map(
      ([sid, ts]) => `<div class="pickSession">
   <label><input type="checkbox" data-check="${sid}" ${tx.selected.has(sid) ? "checked" : ""} ${tx.selected.size === 1 && tx.selected.has(sid) ? "disabled" : ""}>Conversation ${sid}</label>
   <button data-focus="${sid}" aria-label="Zoom to conversation ${sid}, M${ts[0].m}–M${ts.at(-1).m}" title="Zoom to conversation ${sid}">M${ts[0].m}–M${ts.at(-1).m}</button>
  </div>`,
    )
    .join("")}</div>
  <div class="pickFoot"><button id="applyTracks">Fit selected conversations</button><button data-done>Done</button></div>`;
}
function syncOptions() {
  if ($("#txPicker").hidden) return;
  const el = $("#txPicker"),
    y = el.scrollTop,
    x = el.querySelector(".pickList")?.scrollTop || 0;
  const id = document.activeElement?.dataset;
  el.innerHTML = trackOptions();
  el.scrollTop = y;
  el.querySelector(".pickList").scrollTop = x;
  if (id?.role || id?.check)
    el
      .querySelector(
        id.role
          ? '[data-role="' + id.role + '"]'
          : '[data-check="' + id.check + '"]',
      )
      ?.focus({ preventScroll: true });
}
function restoreView() {
  tx.selected = new Set(tx.groups.keys());
  tx.roles = new Set(["u", "a"]);
  setBounds();
  updatePlot();
  syncOptions();
}
function previewText(m) {
  const { messageEvent, text } = tx.trace.messages[m - 1];
  const { fields } = messageEvent.message;
  return isSay(fields) ? text : structuredText(fields, true);
}
function dotChooser(node, ids) {
  const rows = ids.map((id) => tx.data[id - 1]);
  const title = ids.length + " messages at this zoom";
  const html = `<div class="pickHead"><b>${title}</b><button data-done>Close</button></div><div class="msgChoices" role="group" aria-label="Choose a message"><small>↑ ↓ Browse · Enter select · Esc close</small>${rows
    .map((t) => {
      const text = previewText(t.m);
      return `<button tabindex="${t === rows[0] ? 0 : -1}" data-pick="${t.m}"><b>M${t.m}</b><span>Conversation ${t.s} · ${timeLabel(t, tx.mode === "utc")}</span><span>${excerpt(text, 125)}</span></button>`;
    })
    .join("")}</div>`;
  pop("txList", node, html);
}
function sessionChoice(node, ids) {
  const html = `<div class="pickHead"><b>Conversations sharing this range</b><button data-done>Close</button></div>${ids
    .map((s) => {
      const ts = tx.groups.get(s);
      return `<div class="pickSession"><button data-focus="${s}">Conversation ${s}</button><span>M${ts[0].m}–M${ts.at(-1).m}</span></div>`;
    })
    .join("")}`;
  pop("txList", node, html);
}
function selectSession(id, on) {
  if (on) tx.selected.add(id);
  else if (tx.selected.size > 1) tx.selected.delete(id);
  const [start, stop] = bounds(tx.groups.get(id));
  if (on && (start < tx.left || stop > tx.left + tx.span)) fitTracks();
  else updatePlot();
  syncOptions();
}
document.addEventListener("change", (e) => {
  if (!tx || !e.target.closest(".chrono")) return;
  const a = e.target;
  if (a.id === "singleTrack" && a.value) {
    const sid = Number(a.value);
    hideMenus();
    tx.selected = new Set([sid]);
    focusSession(sid);
    $("#tracks").focus({ preventScroll: true });
    return;
  }
  if (a.id === "clockMode") {
    const was = isOrder();
    const changed = was !== (a.value === "order");
    const zoomed = tx.span < tx.total - 0.001;
    const range =
      changed && zoomed
        ? tx.data.filter((t) => {
            if (!tx.selected.has(t.s)) return false;
            if (was) return inRange(t.m - 0.5, t.m - 0.5);
            return inRange(t.at, t.at);
          })
        : [];
    tx.mode = a.value;
    stampRows();
    if (changed) {
      setBounds();
      if (range.length) {
        const [start, end] = bounds(range);
        const margin = isOrder() ? 0 : Math.max(100, (end - start) * 0.025);
        const size = Math.max(minSpan(), end - start + 2 * margin);
        setWindow((start + end - size) / 2, size);
        return;
      }
      if (tx.selected.size < tx.groups.size) {
        fitTracks();
        return;
      }
    }
    updatePlot();
  }
  if (a.dataset.role) {
    if (a.checked) tx.roles.add(a.dataset.role);
    else if (tx.roles.size > 1) tx.roles.delete(a.dataset.role);
    updatePlot();
    syncOptions();
  }
  if (a.dataset.check) selectSession(+a.dataset.check, a.checked);
});
document.addEventListener(
  "click",
  (e) => {
    if (!tx) return;
    const t = e.target,
      b = t.closest("button");
    if (!t.closest(".txFloat,#tracks,#timingHelp,.node,.txBand,.eventMark"))
      hideMenus();
    if (!b || !b.closest(".chrono")) return;
    if (skipClick && e.detail) {
      skipClick = false;
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    const { expand, focus, pick, sessions, members } = b.dataset;
    if (members) {
      dismissTip();
      const ids = members.split(",").map(Number);
      e.preventDefault();
      e.stopImmediatePropagation();
      if (ids.length > 1) {
        dotChooser(b, ids);
        return;
      }
      hideMenus();
      jumpToMessage(+b.dataset.jump);
      return;
    }
    if (pick) {
      hideMenus();
      jumpToMessage(+pick);
      if (!e.detail) {
        inspectEvents();
        dismissTip();
      }
      return;
    }
    if (sessions) {
      const ids = sessions.split(",").map(Number);
      if (ids.length > 1) {
        sessionChoice(b, ids);
        return;
      }
      hideMenus();
      focusSession(ids[0]);
      if (!e.detail) $(".txBand.active")?.focus({ preventScroll: true });
      return;
    }
    if (focus) {
      const opener = b.closest(".txFloat")?.ref;
      hideMenus();
      focusSession(+focus);
      if (!e.detail) {
        const target = opener?.isConnected
          ? opener
          : $('.sessionLine [data-focus="' + focus + '"]') ||
            $(".txBand.active");
        target?.focus({ preventScroll: true });
      }
      return;
    }
    if (expand) {
      const s = +expand;
      if (!tx.selected.has(s)) tx.selected.add(s);
      if (tx.opened.has(s)) tx.opened.delete(s);
      else tx.opened.add(s);
      renderTracks();
      updatePlot();
      const button = $('[data-expand="' + s + '"]');
      button.focus({ preventScroll: true });
      const row = button.closest(".txChannel"),
        host = $("#txRows");
      const offset =
        row.getBoundingClientRect().top - host.getBoundingClientRect().top;
      if (offset < 0 || offset + row.offsetHeight > host.clientHeight)
        host.scrollTop += offset;
    }
    if (b.hasAttribute("data-restore")) restoreView();
    if (b.hasAttribute("data-done")) {
      const opener = b.closest(".txFloat")?.ref;
      hideMenus();
      opener?.focus({ preventScroll: true });
    }
    switch (b.id) {
      case "resetView":
        hideMenus();
        tx.mode = $("#clockMode").value = tx.defaultMode;
        stampRows();
        tx.expanded = false;
        tx.opened.clear();
        renderTracks();
        restoreView();
        $("#tracks").focus({ preventScroll: true });
        break;
      case "inspectEvents":
        inspectEvents();
        break;
      case "timingHelp":
        pop("txHelp", b);
        break;
      case "tracks":
        pop("txPicker", b, trackOptions());
        break;
      case "applyTracks":
        hideMenus();
        fitTracks();
        $("#tracks").focus({ preventScroll: true });
        break;
      case "centerMessage": {
        const t = tx.data[current - 1];
        tx.selected.add(t.s);
        tx.roles.add(t.role);
        tx.lastSid = 0;
        followPlot(t.m, true);
        $(".windowBar").focus({ preventScroll: true });
        break;
      }
      case "sessions": {
        tx.expanded = !tx.expanded;
        tx.lastSid = 0;
        renderTracks();
        updatePlot();
        break;
      }
      case "fit":
        setWindow(0, tx.total);
        break;
      case "zoomIn":
        zoomBy(2);
        break;
      case "zoomOut":
        zoomBy(0.5);
        break;
    }
  },
  true,
);
document.addEventListener("pointerdown", (e) => {
  if (!tx || e.button !== 0) return;
  const surface = e.target.closest(".chrono .surface,.chrono .scrubber");
  if (!surface) return;
  const bar = surface.classList.contains("scrubber");
  const box = surface.getBoundingClientRect();
  const mode = bar
    ? e.target.dataset.edge || (tx.span === tx.total ? "overview" : "bar")
    : e.shiftKey
      ? "pan"
      : "range";
  drag = {
    mode,
    x: e.clientX,
    y: e.clientY,
    box,
    id: e.pointerId,
    lo: tx.left,
    span: tx.span,
    surface,
    grab: e.target.closest(".windowBar") != null,
  };
  skipClick = false;
});
// Firefox starts a text selection before pointer capture when a drag crosses labels.
document.addEventListener("mousedown", (e) => {
  if (!drag || e.button !== 0 || !drag.surface.contains(e.target)) return;
  e.preventDefault();
  e.target.closest("button,.windowBar")?.focus({ preventScroll: true });
});
document.addEventListener("pointermove", (e) => {
  if (!drag || drag.id !== e.pointerId || !tx) return;
  const { x, y, box, lo, span, mode, surface } = drag;
  if (!drag.dragging) {
    if (Math.abs(e.clientX - x) < 6) return;
    if (Math.abs(e.clientY - y) > Math.abs(e.clientX - x)) {
      drag = null;
      return;
    }
    drag.dragging = true;
    hideMenus();
    if (surface.isConnected) surface.setPointerCapture(e.pointerId);
  }
  const dx = (e.clientX - x) / box.width;
  if (mode === "start" || mode === "end") {
    const min = Math.min(tx.total, minSpan());
    const delta = dx * tx.total;
    const start = mode === "start" ? limit(lo + delta, 0, lo + span - min) : lo;
    const end =
      mode === "end" ? limit(lo + span + delta, lo + min, tx.total) : lo + span;
    setWindow(start, end - start);
    return;
  }
  if (mode !== "range" && mode !== "overview") {
    setWindow(lo + dx * (mode === "bar" ? tx.total : -span), span);
    return;
  }
  const area = tx.shell.getBoundingClientRect();
  const hi = limit(e.clientX, box.left, box.right),
    el = $(".txSelection");
  el.hidden = false;
  el.style.left = Math.min(hi, x) - area.left + "px";
  el.style.width = Math.abs(x - hi) + "px";
});
document.addEventListener("pointercancel", () => {
  drag = null;
  if ($(".txSelection")) $(".txSelection").hidden = true;
});
document.addEventListener("pointerup", (e) => {
  if (!drag || drag.id !== e.pointerId || !tx) return;
  const { mode, box, x, span, lo, dragging, grab } = drag;
  drag = null;
  $(".txSelection").hidden = true;
  if (dragging) {
    skipClick = true;
    setTimeout(() => {
      skipClick = false;
    }, 120);
    if (mode === "range" || mode === "overview") {
      const right = limit(e.clientX, box.left, box.right);
      setWindow(
        lo + (span * (Math.min(x, right) - box.left)) / box.width,
        (span * Math.abs(x - right)) / box.width,
      );
    }
  } else if (mode === "bar" && !grab)
    setWindow(((x - box.left) / box.width) * tx.total - span / 2, span);
});
document.addEventListener(
  "wheel",
  (e) => {
    if (!tx || !e.target.closest(".chrono .surface")) return;
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const r = $(".ruler").getBoundingClientRect();
      zoomBy(
        Math.exp(-limit(e.deltaY, -160, 160) / 200),
        (e.clientX - r.left) / r.width,
      );
    } else if (
      tx.span < tx.total &&
      (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY))
    ) {
      e.preventDefault();
      setWindow(
        tx.left + ((e.deltaX || e.deltaY) * tx.span) / $(".ruler").clientWidth,
        tx.span,
      );
    }
  },
  { passive: false },
);
document.addEventListener(
  "keydown",
  (e) => {
    if (e.key === "Escape" && $("#toolHint:not([hidden])")) {
      hideToolHint();
      e.stopImmediatePropagation();
      return;
    }
    if (!tx) return;
    if (e.key === "Escape" && $(".peek")?.ref) {
      dismissTip();
      e.stopImmediatePropagation();
      return;
    }
    if (e.key === "Escape" && $(".txFloat:not([hidden])")) {
      const p = $(".txFloat:not([hidden])");
      hideMenus();
      p.ref?.focus({ preventScroll: true });
      e.stopImmediatePropagation();
      return;
    }
    if (e.key === "Escape" && e.target.matches(".node[data-members]")) {
      $("#inspectEvents").focus();
      e.stopImmediatePropagation();
      return;
    }
    if (
      e.target.matches("input,textarea,select") ||
      !e.target.closest(".chrono")
    )
      return;
    const slider = e.target.closest(".windowBar");
    if (slider && ["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      setWindow(
        e.key === "Home"
          ? 0
          : e.key === "End"
            ? tx.total
            : tx.left + tx.span * (e.key === "ArrowLeft" ? -0.25 : 0.25),
        tx.span,
      );
    }
    if (e.key === "+" || e.key === "=") zoomBy(2);
    if (e.key === "-") zoomBy(0.5);
    if (e.key === "0") setWindow(0, tx.total);
  },
  true,
);

let hits = [];
function matchPosition() {
  const pos = positions[+$(".full").dataset.trace][current - 1] ?? -1;
  const index = hits.indexOf(pos);
  $("#matches").textContent = !$("#within").value.trim()
    ? ""
    : index >= 0
      ? `${index + 1} of ${hits.length}`
      : hits.length === 1
        ? "1 match"
        : hits.length + " matches";
}
function moveMatch(direction) {
  if (!hits.length) return;
  const pos = positions[+$(".full").dataset.trace][current - 1] ?? -1;
  const next =
    direction > 0
      ? (hits.find((x) => x > pos) ?? hits[0])
      : (hits.findLast((x) => x < pos) ?? hits.at(-1));
  reveal(next);
  rememberMessage(current);
}
function highlight(refresh = true) {
  const input = $("#within");
  if (!input) return;
  const q = input.value.trim(),
    t = logs[Number($(".full").dataset.trace)];
  hits = [];
  document.querySelectorAll(".message").forEach((el) => {
    const pos = Number(el.dataset.pos),
      text = t[pos][4];
    if (refresh)
      el.querySelector(".bodyText").innerHTML = messageBody(text, t[pos][5], q);
    if (!el.hidden && q && match(text, q)) hits.push(pos);
  });
  hits.sort((a, b) => a - b);
  matchPosition();
  $("#prevHit").hidden = $("#nextHit").hidden = !hits.length;
}
document.addEventListener("change", (e) => {
  const { id, value } = e.target;
  if (id === "laneCount") {
    setLaneCount(value);
    updatePlot();
  }
  if (id === "line" && value !== "") {
    reveal(Number(value));
    if ($(".located")?.dataset.m) rememberMessage(current);
    e.target.value = "";
  }
});
document.addEventListener("input", (e) => {
  if (e.target.id === "within") {
    highlight();
    updatePlot();
  }
});
document.addEventListener("keydown", (e) => {
  if (e.target.id === "within" && e.key === "Enter" && !e.isComposing) {
    e.preventDefault();
    moveMatch(e.shiftKey ? -1 : 1);
  }
});
document.addEventListener("click", (e) => {
  if (e.target.id === "returnTop") {
    $("main").focus({ preventScroll: true });
    $(".transcript")?.scrollTo(0, 0);
    window.scrollTo(0, 0);
  }
  if (e.target.id === "nextHit") moveMatch(1);
  if (e.target.id === "prevHit") moveMatch(-1);
  if (e.target.matches(".sourceToggle")) {
    const button = e.target,
      article = button.closest(".message");
    const original = button.getAttribute("aria-pressed") !== "true";
    button.setAttribute("aria-pressed", String(original));
    article.querySelector(".bodyText").hidden = original;
    let source = article.querySelector(".rawText");
    if (!source) {
      source = document.createElement("div");
      source.className = "rawText";
      source.textContent =
        logs[+article.closest("[data-trace]").dataset.trace][
          +article.dataset.pos
        ][4];
      article.querySelector(".bodyText").after(source);
    }
    source.hidden = !original;
  }
});

// Conversation visibility is shared by the timeline, transcript, search and step controls.
const inSessions = (m) =>
  !tx || (!!tx.data[m - 1] && visiblePoint(tx.data[m - 1]));
function syncSessions() {
  if (!tx) return;
  const stamp = [...tx.selected].join(",") + "|" + [...tx.roles].join(",");
  if (tx.applied === stamp) return;
  tx.applied = stamp;
  tx.visibleEvents = tx.storedEvents.filter((r) =>
    r.item ? visiblePoint(r.item) : tx.selected.has(r.s),
  );
  const paper = $(".paper");
  if (!paper) return;
  if (!tx.data.some(visiblePoint)) {
    tx.roles = new Set(["u", "a"]);
    updatePlot();
    return;
  }
  for (const el of paper.querySelectorAll("[data-m],.boundary,.systemEvent")) {
    const s = Number(
      el.dataset.sid || el.dataset.session || logs[tx.i][el.dataset.pos]?.[0],
    );
    el.hidden = el.dataset.m ? !inSessions(+el.dataset.m) : !tx.selected.has(s);
  }
  if ($("#within")) highlight(false);
  if (!current) {
    if (tx.ready) syncEvents(0);
    return;
  }
  const shown = new Set(
    txAll(".paper .message:not([hidden])").map((el) => Number(el.dataset.m)),
  );
  const candidates = messageOptions().filter((t) => shown.has(t.m));
  if (!candidates.length) {
    if (tx.ready) syncEvents(0);
    return;
  }
  if (!candidates.some((t) => t.m === current)) {
    const same = candidates.filter((t) => t.s === tx.data[current - 1]?.s);
    const nearest = (same.length ? same : candidates).reduce((a, b) =>
      Math.abs(a.m - current) <= Math.abs(b.m - current) ? a : b,
    );
    jumpToMessage(nearest.m);
  } else {
    syncPoint(current);
  }
}
function ensureSession(m) {
  if (!tx || !tx.data[m - 1] || !$('.paper [data-m="' + m + '"]')?.hidden)
    return;
  tx.selected.add(tx.data[m - 1].s);
  tx.roles.add(tx.data[m - 1].role);
  $("#feedback").textContent =
    "Added Conversation " + tx.data[m - 1].s + " for M" + m;
  updatePlot();
}
function messageOptions() {
  return tx.data.filter(visiblePoint);
}
function stepMessage(direction) {
  const options = messageOptions();
  const next =
    direction > 0
      ? options.find((t) => t.m > current)
      : options.findLast((t) => t.m < current);
  if (next) jumpToMessage(next.m);
}
document.addEventListener("keydown", (e) => {
  if (
    !tx ||
    e.target.closest(".txFloat,textarea,select,input,[contenteditable=true]") ||
    e.altKey ||
    e.ctrlKey ||
    e.metaKey ||
    e.defaultPrevented
  )
    return;
  if ($("#timeGrid").hidden) {
    if (!["w", "f"].includes(e.key.toLowerCase())) return;
    $("#foldTime").click();
  }
  const key = e.key.toLowerCase();
  const actions = {
    w: () => zoomBy(2),
    s: () => zoomBy(0.5),
    a: () => setWindow(tx.left - 0.25 * tx.span, tx.span),
    d: () => setWindow(tx.left + 0.25 * tx.span, tx.span),
    f: () => focusSession(tx.data[current - 1]?.s),
    "?": () => $("#timingHelp").click(),
  };
  if (Object.hasOwn(actions, key)) {
    e.preventDefault();
    actions[key]();
  }
});

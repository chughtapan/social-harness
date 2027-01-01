/** @file Compares event timestamps without changing the order of the stored events. */
function attachStoredEvents(events) {
  const storedEvents = new Map(events.map((event) => [event.position, event]));
  $(".reading").addEventListener(
    "toggle",
    ({ target }) => {
      if (!target.open) return;
      if (target.matches(".log .typeList")) {
        target.scrollIntoView({ block: "nearest" });
        return;
      }
      const event = storedEvents.get(target.dataset.position);
      if (!event || target.querySelector("pre")) return;
      const pre = document.createElement("pre");
      pre.textContent = JSON.stringify(event, null, 2);
      target.append(pre);
    },
    true,
  );
}
function eventDetails(event) {
  return `<details data-position="${escapeHTML(event.position)}" data-type="${escapeHTML(event.type)}"><summary title="${escapeHTML(event.type)}">${escapeHTML(eventName(event))}</summary></details>`;
}
function eventSummary(e) {
  switch (e.type) {
    case "monitoring.type-inference-run":
      return typeLinks(e.messageTypes) || "No matching type";
    case "firewall.blocked":
      return [e.rule, ...e.feedback].map(escapeHTML).join(" · ");
    case "monitoring.alert":
      return `<a class="alertLink" href="${linkTo("alerts", { id: e.conversationId, event: e.position })}">${escapeHTML(e.signature)} ↗</a>`;
    case "conversation.message-received": {
      const { sender, fields } = e.message;
      return [senderLabel(sender), isSay(fields) ? "" : typeLink(fields)]
        .filter(Boolean)
        .join(" · ");
    }
    default:
      return "";
  }
}
function linkedEvents(m) {
  return [
    m.messageEvent,
    m.firewallEvent,
    m.delivery,
    ...m.runs,
    ...m.alerts,
  ].filter(Boolean);
}
function messageIndex(messages) {
  const index = new Map();
  messages.forEach((m, i) => {
    for (const event of linkedEvents(m)) index.set(event.position, i + 1);
  });
  return index;
}
const eventNames = {
  "conversation.started": "Started",
  "conversation.closed": "Closed",
  "conversation.message-received": "Received",
  "firewall.allowed": "Allowed",
  "firewall.blocked": "Blocked",
  "conversation.message-delivered": "Delivered",
  "monitoring.type-inference-run": "Type check",
  "monitoring.alert": "Alert",
};
function eventName(event) {
  return Object.hasOwn(eventNames, event.type)
    ? eventNames[event.type]
    : event.type;
}

function eventTrack({ events, chats, index }, messages) {
  const sessions = new Map(chats.map((c, i) => [c.id, i + 1]));
  const epoch = messages[0].epoch;
  let duration = 1;
  let preceding = 0;
  const storedEvents = events.map((e) => {
    const m = index.get(e.position);
    const item = messages[m - 1];
    const at = e.timestamp - epoch;
    duration = Math.max(duration, at);
    if (e.type === "conversation.message-received") preceding = m;
    if (item) {
      item.start = Math.min(item.start, at);
      item.stop = Math.max(item.stop, at);
    }
    return {
      e,
      at,
      order: m ? m - 0.5 : preceding,
      item,
      s: sessions.get(e.conversationId),
    };
  });
  return { storedEvents, duration };
}

function selectedTime(item) {
  if (isOrder()) return shownAt(item);
  const storedEvent = params.get("storedEvent");
  const active =
    storedEvent && tx.storedEvents.find((r) => r.e.position === storedEvent);
  return active?.item === item ? active.at : item.at;
}

function syncEvents(m) {
  if (params.get("panel") !== "events") return;
  const key = tx.applied + "|" + m;
  if (tx.listKey === key) return;
  tx.listKey = key;
  const list = $("#eventList");
  const visible = tx.visibleEvents;
  const storedEvent = params.get("storedEvent");
  const active =
    storedEvent && visible.find((r) => r.e.position === storedEvent);
  if (storedEvent && (!active || (active.item && active.item.m !== m))) {
    params.delete("storedEvent");
    $("#eventMarks [aria-current]")?.removeAttribute("aria-current");
    if (params.get("only") === "event") {
      for (const k of ["panel", "only", "origin"]) params.delete(k);
      list.replaceChildren();
      list.hidden = true;
      $("#eventToggle").setAttribute("aria-expanded", "false");
      return;
    }
  }
  if (!visible.some((r) => r.e.position === params.get("origin")))
    params.delete("origin");
  list.hidden = false;
  list.innerHTML = eventLog(
    { ...tx.trace, events: visible.map((r) => r.e) },
    m,
  );
  if (!main.hasAttribute("aria-busy")) locateEvent(tx.trace, m, false);
}

function drawEventTrack(width) {
  const active = params.get("storedEvent");
  const marks = $("#eventMarks");
  const key = [tx.mode, tx.applied, tx.left, tx.span, width, active].join(":");
  if (marks.dataset.view === key) return;
  marks.dataset.view = key;
  const x = (r) => localX(isOrder() ? r.order : r.at);
  const visible = tx.visibleEvents;
  const groups = [];
  for (const r of visible
    .filter((r) => x(r) >= 0 && x(r) <= 1)
    .sort((a, b) => x(a) - x(b))) {
    const last = groups.at(-1);
    if (last && (x(r) - x(last[0])) * width < 31) last.push(r);
    else groups.push([r]);
  }
  const shown = groups.reduce((n, g) => n + g.length, 0);
  $("#eventCount").textContent =
    shown === visible.length ? countText(shown) : shown + "/" + visible.length;
  tx.eventGroups = groups;
  fitTrackCounts(marks, groups, width);
  marks.innerHTML = groups
    .map((group, i) => {
      const cursor = group.find((r) => r.e.position === active);
      const { e, item } = cursor || group[0];
      const at = x(group[0]);
      const name = eventName(e);
      const time = new Date(e.timestamp).toISOString().slice(11, 23);
      const count = group.length;
      const label =
        count > 1
          ? countText(count) + " events"
          : name + (item ? " · M" + item.m : "") + " · " + time + " UTC";
      const next = groups[i + 1];
      const spaceAfter = ((next ? x(next[0]) : 1) - at) * width;
      const spaceBefore = (at - (i ? x(groups[i - 1][0]) : 0)) * width;
      const caption =
        count === 1 &&
        name.length <= 12 &&
        (spaceAfter > 148 || (spaceBefore > 148 && !next));
      const hot = group.some(
        ({ e }) =>
          e.type === "monitoring.alert" || e.type === "firewall.blocked",
      );
      const tone = hot ? "notable" : count === 1 ? item?.role || "" : "";
      return `<button type="button" class="eventMark ${tone}" data-group="${i}" style="--x:${pc(at)}" tabindex="${i === 0 ? 0 : -1}" title="${escapeHTML(label)}" aria-label="${escapeHTML(label)}" ${cursor ? 'aria-current="location"' : ""}><i>${count > 1 ? count : ""}</i>${caption ? `<span class="${spaceAfter > 148 ? "right" : "left"}">${item ? "M" + item.m + " · " : ""}${escapeHTML(name)}</span>` : ""}</button>`;
    })
    .join("");
}

function eventChoices(control, group) {
  const selected = params.get("storedEvent");
  const ordered = [...group].sort((a, b) => firstStored(a.e, b.e));
  const currentIndex = ordered.findIndex(({ e }) => e.position === selected);
  const choices = ordered.map(
    ({ e, item }, i) =>
      `<button type="button" data-event="${escapeHTML(e.position)}" tabindex="${i === Math.max(0, currentIndex) ? 0 : -1}" ${i === currentIndex ? 'aria-current="location"' : ""}><b>${item ? "M" + item.m + " · " : ""}${escapeHTML(eventName(e))}</b>${shortTime(e.timestamp, 3)}</button>`,
  );
  pop(
    "txList",
    control,
    `<div class="pickHead"><b>${plural(group.length, "event")} · stored order</b><button data-done>Close</button></div><div class="msgChoices" role="group" aria-label="Choose an event">${choices.join("")}</div>`,
  );
}
document.addEventListener("click", (e) => {
  const control = e.target.closest("#eventToggle,.eventMark,[data-event]");
  if (!control || !tx) return;
  const group = tx.eventGroups?.[control.dataset.group];
  if (group?.length > 1) return eventChoices(control, group);
  const close =
    control.id === "eventToggle" && params.get("panel") === "events";
  const storedEvent = control.dataset.event || group?.[0].e.position;
  const message =
    storedEvent &&
    tx.storedEvents.find((r) => r.e.position === storedEvent)?.item;
  rememberReader();
  rememberPlace();
  go(
    path(view, {
      panel: close ? null : "events",
      timeline: "open",
      only: storedEvent ? "event" : null,
      origin: null,
      storedEvent: storedEvent || null,
      ...(storedEvent
        ? { msg: message?.m || null, at: message?.messagePosition || null }
        : {}),
    }),
  );
});

function selectedEvent(e, m) {
  const all = path(view, { only: null });
  const detail = eventSummary(e);
  return `<div class="selectedEvent" tabindex="-1">
    <span class="eventId">Event ${escapeHTML(e.position)}</span>${eventDetails(e)}
    ${m ? `<a class="mTag" href="${path(view, selectionFor(m))}" data-jump="${m}">M${m}</a>` : ""}
    ${detail ? `<div class="eventFact">${detail}</div>` : ""}
    ${stamp(e.timestamp, 3)}<a data-clock href="${all}" class="eventScope">All events ${icon("arrow")}</a>
  </div>`;
}

function eventLog({ events, messages, chats, index }, selected) {
  const selectedItem = messages[selected - 1];
  if (params.get("only") === "event") {
    const event = events.find((e) => e.position === params.get("storedEvent"));
    if (event) return selectedEvent(event, index.get(event.position));
  }
  const only = selectedItem && params.get("only") === "message";
  const visible = only
    ? events.filter((e) => index.get(e.position) === selected)
    : events;
  if (!visible.length)
    return '<p class="noData">No events in these tracks.</p>';
  const origin =
    visible.find((e) => e.position === params.get("origin")) || visible[0];
  const low = visible.reduce((min, e) => Math.min(min, e.timestamp), Infinity);
  const high = visible.reduce(
    (max, e) => Math.max(max, e.timestamp),
    -Infinity,
  );
  const locationOf = (e) => (e.timestamp - low) / Math.max(high - low, 1);
  const ref = locationOf(origin);
  const label = "event " + escapeHTML(origin.position);
  const selection = {
    msg: selected || null,
    at: selectedItem?.messageEvent.position || null,
  };
  const reset =
    origin === visible[0]
      ? ""
      : `<a data-clock class="resetClock" href="${path(view, { ...selection, origin: null })}">Reset</a>`;
  const scope = selectedItem
    ? `<a data-clock class="eventScope" href="${path(view, { ...selection, only: only ? null : "message", origin: null })}">${only ? "Show all" : "M" + selected + " only"}</a>`
    : "";
  const warning = visible.some(
    (e, i) => i > 0 && e.timestamp < visible[i - 1].timestamp,
  );
  const rows = visible
    .map((e) => {
      const m = index.get(e.position),
        item = messages[m - 1];
      const link = path(view, {
        storedEvent: e.position,
        msg: m || null,
        at: item?.messageEvent.position || null,
      });
      const tag =
        chats.length > 1
          ? "C" +
            (item?.session ||
              chats.findIndex((chat) => chat.id === e.conversationId) + 1)
          : "";
      const outsidePair =
        params.has("pair") &&
        params.get("id") === params.get("pair") &&
        ![params.get("target"), params.get("versus")].includes(
          item?.messageEvent.position,
        );
      const back = m
        ? `<a data-clock class="mTag" href="${path(view, { msg: m, at: item.messageEvent.position, storedEvent: e.position, only: "event", timeline: "open", layout: outsidePair ? "time" : params.get("layout"), reveal: 1 })}">${tag} M${m}</a>`
        : tag || "—";
      const note =
        e === origin ? "Reference" : duration(e.timestamp - origin.timestamp);
      const x = locationOf(e);
      const tone =
        e.type === "monitoring.alert" ? "hasAlert" : item?.role || "";
      const detail = eventSummary(e);
      return `<div class="logRow ${tone}" id="stored-${escapeHTML(e.position)}" tabindex="-1">
      <a data-clock href="${link}" class="logNumber">${escapeHTML(e.position)}</a>${shortTime(e.timestamp, 3)}
      <a data-clock class="relative" href="${path(view, { ...selection, origin: e.position })}" title="Set event ${escapeHTML(e.position)} as the time reference" ${e === origin ? 'aria-current="true"' : ""} aria-label="${note} from ${label}. Set event ${escapeHTML(e.position)} as reference">${note}</a>
      <span class="eventScale" aria-hidden="true" style="--place:${pc(x)};--since:${pc(Math.min(x, ref))};--distance:${pc(Math.abs(x - ref))}"><i></i></span>
      <div class="eventDetail">${eventDetails(e)}${detail ? `<div class="eventFact">${detail}</div>` : ""}</div>
      <span class="atMessage" title="${escapeHTML(e.conversationId)}">${back}</span></div>`;
    })
    .join("");
  return `<section class="log${only ? " messageLog" : ""}" aria-label="Stored events" tabindex="0" style="--reference:${pc(ref)}">
    <div class="logClock"><div class="logLegend">
      <div><span>${only ? `M${selected} · ${visible.length} of ${events.length} events · ` : ""}Stored order · UTC</span><span>Time from <b>${label}</b> ${reset}</span>${scope}</div>
      ${warning ? '<span class="logHint">Timestamps differ from stored order.</span>' : ""}
    </div>
    <div class="logHead"><span>ID</span><span>Recorded · UTC</span><span>From ${origin.position}</span><span class="spanScale">${duration(high - low)} range</span><span>Event</span><span>Message</span></div></div>
    ${rows}</section>`;
}

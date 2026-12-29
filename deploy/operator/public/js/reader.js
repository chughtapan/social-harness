/** @file Links the recorded decisions, deliveries, inferred types and alerts to a conversation’s messages. */
function findButton(trace) {
  if (!trace.messages.length) return "";
  return `<button type="button" id="findMessage" aria-label="Find or go to a message" aria-expanded="false" aria-controls="readerTools" aria-keyshortcuts="/">${icon("find")} Find</button>`;
}
function readerTools(messages) {
  return `<div class="readerTools" id="readerTools" hidden>
 <button id="returnTop" aria-label="↑ Top of conversation">↑ Top</button>
 <label class="within"><span class="sr">Find text</span><input id="within" type="search" placeholder="Find text" aria-describedby="findKeys" autocomplete="off"></label>
 <span class="sr" id="findKeys">Enter for next match, Shift Enter for previous. Search wraps at either end.</span>
 <span id="matches" role="status"></span>
 <button id="prevHit" aria-label="Previous match" title="Previous match (Shift + Enter)" hidden>Previous</button>
 <button id="nextHit" aria-label="Next match" title="Next match (Enter)" hidden>Next</button>
 <label class="jump"><span class="sr">Jump to message</span><select id="line"><option value="">Go to message</option>${messages.map((m, j) => `<option value="${j}">M${j + 1} · ${who[m.role]}</option>`).join("")}</select></label></div>`;
}

// A reused message ID is not a unique link. Inference records identify a
// delivery by its event position. Alerts only identify the conversation and ID.
function collectMessages(events) {
  const messages = [],
    pending = new Map(),
    deliveries = new Map(),
    unique = new Map();
  for (const event of events) {
    if (event.type === "conversation.message-received") {
      const { id, sender, fields } = event.message;
      const text =
        typeof fields.text === "string"
          ? fields.text
          : JSON.stringify(fields, null, 2);
      const m = {
        receipt: event,
        role: sender === "server" ? "a" : "u",
        text,
        alerts: [],
        runs: [],
      };
      messages.push(m);
      pending.set(id, m);
      unique.set(id, unique.has(id) ? null : m);
    } else if (
      event.type === "firewall.allowed" ||
      event.type === "firewall.blocked"
    ) {
      const m = pending.get(event.msgId);
      if (m) m.decision = event;
      if (event.type === "firewall.blocked") pending.delete(event.msgId);
    } else if (event.type === "conversation.message-delivered") {
      const m = pending.get(event.message.id);
      if (!m) continue;
      m.delivery = event;
      deliveries.set(event.position, m);
      pending.delete(event.message.id);
    }
  }
  const other = [];
  for (const event of events) {
    if (event.type === "monitoring.type-inference-run") {
      const m = deliveries.get(event.messageCursor);
      if (m) m.runs.push(event);
    } else if (event.type === "monitoring.alert") {
      const m = unique.get(event.msgId);
      if (m) m.alerts.push(event);
      else other.push(event);
    }
  }
  return { messages, other };
}
function typeLabel(fields) {
  return [fields.norm, fields.type].filter(Boolean).map(escapeHTML).join(" / ");
}
function alertDetails(event) {
  const name = escapeHTML(event.signature);
  const title = event.msgId ? "Alert" : "Conversation alert";
  const url = linkTo("alerts", {
    event: event.position,
    id: event.conversationId,
  });
  return `<div class="observedAlert"><a class="alertLink" href="${url}">${title} · ${name} ↗</a> · ${stamp(event.timestamp)}
    <p>${escapeHTML(event.reason)}</p></div>`;
}
function messageBody(text, fields, q = "") {
  if (typeof fields.text === "string")
    return presentMessage(formatText(text, q));
  const rows = Object.entries(fields)
    .filter(([key]) => key !== "norm" && key !== "type")
    .map(
      ([key, value]) =>
        `<dt>${formatText(key, q)}</dt><dd>${formatText(JSON.stringify(value), q)}</dd>`,
    );
  return rows.length
    ? `<dl class="payloadFields">${rows.join("")}</dl>`
    : typeLabel(fields);
}
function messageMarkup(m, pos, comparing = false) {
  const { receipt, decision, delivery, runs, alerts, role, text } = m;
  const { id, fields } = receipt.message;
  const blocked = decision?.type === "firewall.blocked";
  const decisionLabel = blocked
    ? "Blocked"
    : decision
      ? "Allowed"
      : "No decision recorded";
  const declared = typeLabel(fields) ? typeLink(fields, "declared") : "—";
  const matched = runs
    .flatMap((run) => run.messageTypes)
    .map((t) => typeLink(t))
    .join(", ");
  const textCheck =
    delivery && fields.norm === "message" && fields.type === "say";
  const check =
    matched ||
    (runs.length ? "No matching type" : textCheck ? "No check recorded" : "");
  const label =
    (comparing ? check : matched) ||
    (!textCheck && !blocked && typeof fields.text !== "string" ? declared : "");
  const outcome =
    decision && delivery && !blocked
      ? ""
      : `<span class="outcome${blocked ? " blocked" : ""}">${decisionLabel}${!delivery && !blocked ? " · No delivery" : ""}</span>`;
  const alertNames = alerts.map((event) => {
    if (view === "alerts" && event.position === params.get("event"))
      return `<b class="alertBadge">Alert ${escapeHTML(event.position)}</b>`;
    const url = linkTo("alerts", {
      event: event.position,
      id: event.conversationId,
    });
    return `<a href="${url}" class="alertLink">Alert · ${escapeHTML(event.signature)} ↗</a>`;
  });
  const info = [
    ["Message ID", escapeHTML(id)],
    [
      "Conversation",
      `<a href="${linkTo("conversations", { id: receipt.conversationId, event: receipt.position })}">${escapeHTML(receipt.conversationId)} ↗</a>`,
    ],
    ...agentFields(receipt.client),
    ["Received", stamp(receipt.timestamp, 3)],
    ["Firewall", decisionLabel],
    ["Type from sender", declared],
    ["Harness match", check],
    [
      "Delivered",
      delivery ? stamp(delivery.timestamp, 3) : "No delivery recorded",
    ],
    ...runs.map((run) => [
      "Type check",
      duration(run.timestamp - delivery.timestamp) + " after delivery",
    ]),
  ];
  if (m.publication) {
    const { revision, timestamp } = m.publication;
    info.push(
      [
        "Published by receipt",
        `<a href="${linkTo("configuration", { revision })}">Revision ${revision} ↗</a> · ${stamp(timestamp)}`,
      ],
      ["Serving at receipt", "Unknown"],
    );
  }
  const total = linkedEvents(m).length;
  const eventLink = path(view, {
    panel: "events",
    record: receipt.position,
    timeline: "open",
    only: "message",
    origin: null,
    msg: pos + 1,
    at: receipt.position,
  });
  return `<article class="message ${role}" id="event-${pos}" data-sid="${m.session}" data-receipt="${receipt.position}" data-pos="${pos}" data-m="${pos + 1}" tabindex="-1">
  <div class="byline"><b>${who[role]}</b>
   ${outcome}
   ${typeof fields.text !== "string" || /\*\*[^*\n]+\*\*|\x60[^\x60\n]+\x60/.test(text) ? `<button class="sourceToggle" aria-label="Original text of M${pos + 1}" aria-pressed="false">Original</button>` : ""}
   ${stampMarkup(0, pos, pos + 1)}
  </div>
  <div class="bodyText">${messageBody(text, fields)}</div>
  ${
    blocked
      ? facts([
          ["Rule", escapeHTML(decision.rule)],
          ["Feedback", decision.feedback.map(escapeHTML).join("<br>")],
        ])
      : ""
  }
  <div class="annotation">${alertNames.join("")}${label}
   <a class="messageEvents" href="${eventLink}" data-clock aria-label="M${pos + 1} · ${plural(total, "event")} on timeline">${plural(total, "event")}</a></div>
  <details class="source lifecycle"><summary>Details<span class="sr"> for M${pos + 1}</span></summary>
   ${facts(info)}
  </details>
 </article>`;
}
function clientOf(chat) {
  return chat.events.find((e) => e.client)?.client;
}
function firstStored(a, b) {
  return Number(BigInt(a.position) - BigInt(b.position));
}
function collectTrace(chats) {
  chats.sort((a, b) => firstStored(a.events[0], b.events[0]));
  const events = chats.flatMap((chat) => chat.events).sort(firstStored);
  const messages = [],
    other = [];
  for (const [i, chat] of chats.entries()) {
    const one = collectMessages(chat.events);
    for (const m of one.messages)
      messages.push({
        ...m,
        session: i + 1,
        publication: chat.publications?.[m.receipt.position],
      });
    other.push(...one.other);
  }
  messages.sort((a, b) => firstStored(a.receipt, b.receipt));
  const times = messages.map((m) => m.receipt.timestamp);
  clocks = [
    [events.reduce((a, e) => Math.min(a, e.timestamp), Infinity), times],
  ];
  logs = [
    messages.map((m, i) => [
      m.session,
      i + 1,
      i,
      m.role,
      m.text,
      m.receipt.message.fields,
    ]),
  ];
  positions = [messages.map((_, i) => i)];
  return { events, messages, other, chats, index: messageIndex(messages) };
}
function startBoundary(chat, num) {
  const url = linkTo("conversations", { id: chat.id });
  return `<div class="boundary" data-session="${num}"><a href="${url}" aria-label="Open conversation ${num}">Conversation ${num} ↗</a>
    <span>${escapeHTML(chat.id)}</span>${clientLink(clientOf(chat))}</div>`;
}
function thread(trace) {
  const { messages, chats, other } = trace;
  const boundary = (m, j) =>
    chats.length > 1 && m.session !== messages[j - 1]?.session
      ? startBoundary(chats[m.session - 1], m.session)
      : "";
  return `<section class="paper" aria-label="Recorded messages">
     ${other
       .filter((e) => view !== "alerts" || params.get("event") !== e.position)
       .map(alertDetails)
       .join("")}
     ${messages.map((m, j) => boundary(m, j) + messageMarkup(m, j)).join("") || "<p>No messages recorded.</p>"}

  </section>`;
}
function selectionFor(m, at = null) {
  const event = view === "alerts" ? params.get("event") : null;
  return { msg: m || null, at, event, record: null, panel: null };
}
function comparisonViews() {
  if (!params.has("pair")) return "";
  const split = params.get("layout") !== "time";
  return `<div class="tabs">
   <a data-layout="" href="${path(view, { layout: null })}" ${split ? 'aria-current="page"' : ""}><span class="wideLabel">Side by side</span><span class="stackLabel">Compare</span></a>
   <a data-layout="time" href="${path(view, { layout: "time" })}" ${!split ? 'aria-current="page"' : ""}>Stored order</a></div>`;
}
function traceTitle(trace) {
  const first = trace.chats[0];
  const closed = first.events.find((e) => e.type === "conversation.closed");
  const title = params.has("pair") ? "Comparison" : escapeHTML(first.id);
  const client = trace.chats.length === 1 ? clientLink(clientOf(first)) : "";
  const state =
    trace.chats.length === 1
      ? closed
        ? "Closed · " + stamp(closed.timestamp)
        : "No close recorded"
      : "";
  const peer = params.get("pair");
  const tools = peer
    ? `<a id="endComparison" href="${path(view, { ...withoutReader, pair: null })}">End comparison</a>`
    : `<a class="smallButton" href="${linkTo("conversations", { pin: first.id })}">Compare…</a>`;
  const from = params.get("eventRef");
  const related = from
    ? `<a class="alertLink" href="${linkTo("alerts", { event: from })}">Back to Alert ${escapeHTML(from)}</a>`
    : "";
  return `<div class="trail"><a href="${listUrl()}">← ${pages[view].title}</a>${related}${peer ? "" : `<span>First event · ${stamp(first.events[0].timestamp)}</span>`}<span class="readerActions">${findButton(trace)}${tools}</span></div>
    <div class="titleRow"><div><h1>${title}</h1><div class="subline">${client} ${state ? " · " + state : ""}</div></div>${comparisonViews()}</div>`;
}
function conversation(trace, evidence) {
  const { messages } = trace;
  const marks = messages.map((m) =>
    m.alerts.length
      ? "Alert"
      : m.decision?.type === "firewall.blocked"
        ? "Blocked"
        : null,
  );
  const showEvents = !messages.length;
  const time = timeline(0, marks, trace);
  const tools = messages.length ? readerTools(messages) : "";
  const chronology = `<div class="chronology">${time}
    <div id="eventList" ${showEvents ? "" : "hidden"}>${showEvents ? eventLog(trace) : ""}</div></div>`;
  const picks = params.has("pair") ? comparisonPicks(trace) : [];
  const parallel = picks.length === 2 && params.get("layout") !== "time";
  const paper = parallel ? parallelThreads(trace, picks) : thread(trace);
  const body = `<div class="transcript">${tools}${paper}</div>`;
  if (evidence) {
    const partial =
      evidence.window?.items.some(
        (row) => !trace.chats.some((chat) => chat.id === row.id),
      ) || evidence.window?.total > evidence.window?.items.length;
    return `<div class="reading full investigation" data-trace="0">
      ${alertHeader(evidence)}
      ${chronology}
      <div class="inspection">
        ${alertEvidence(evidence, messages)}
        <div class="dialogue"><div class="sectionTitle"><h2>${plural(trace.chats.length, "conversation")}${partial ? " shown" : ""}</h2>${findButton(trace)}</div>${body}</div>
      </div></div>`;
  }
  return `<div class="reading full" data-trace="0">${traceTitle(trace)}
    ${comparisonSummary(picks)}${chronology}${body}
  </div>`;
}
function locateEvent(trace, selected, focus = true) {
  const receipt = trace.messages[selected - 1]?.receipt.position;
  const row = document.getElementById(
    "stored-" + (params.get("record") || receipt),
  );
  const box = $(".log");
  if (!box || !row) return;
  row.classList.add("located");
  const top = row.getBoundingClientRect().top - box.getBoundingClientRect().top;
  const inset = $(".logClock").offsetHeight;
  if (top + row.offsetHeight > box.clientHeight || top < inset)
    box.scrollTop = Math.max(0, top - inset - 8);
  if (focus) {
    row.focus({ preventScroll: true });
    if (box.getBoundingClientRect().bottom > innerHeight)
      box.scrollIntoView({ block: "end" });
  }
}
function locateMessage(trace, evidence) {
  attachRecords(trace.events);
  const selected = params.get("at") || params.get("pick");
  const record = params.get("record");
  const msg =
    trace.index.get(record) ||
    trace.index.get(selected) ||
    Number(params.get("msg"));
  initDesk(trace, !evidence && !record && !params.has("event"));
  if (!points.length) return locateEvent(trace, msg);
  restoreTimeline();
  const q = params.get("q");
  const bodyMatch =
    q &&
    params.get("group") !== "events" &&
    trace.messages.some((m) => match(m.text, q));
  const find = params.get("find") ?? (bodyMatch ? q : "");
  if (find && $("#within")) {
    showReaderTools(true);
    $("#within").value = find;
    highlight();
    updatePlot();
  }
  const event = evidence?.observation?.event || params.get("event");
  const target =
    positions[0][msg - 1] !== undefined
      ? msg
      : trace.index.get(record || event);
  tx.ready = true;
  if (params.get("panel") === "events") {
    syncEvents(target || current);
    if (target && inSessions(target)) {
      syncPoint(target);
      const item = $('.message[data-m="' + target + '"]');
      if (item && evidence && !narrowReader()) positionEvidence(item);
    }
    const brief = $(".selectedEvent");
    if (brief) {
      brief.focus({ preventScroll: true });
      const active = $('.message[data-m="' + target + '"]');
      if (active && (!evidence || narrowReader())) {
        const overflow =
          active.getBoundingClientRect().bottom - innerHeight + 12;
        const limit =
          active.getBoundingClientRect().top -
          brief.offsetHeight -
          $("header").offsetHeight -
          16;
        if (overflow > 0)
          window.scrollBy(0, Math.min(overflow, Math.max(0, limit)));
      }
    } else locateEvent(trace, target);
    return;
  }
  if (!target) {
    if (hits.length) reveal(hits[0]);
    return;
  }
  if (params.has("reveal")) ensureSession(target);
  if ($(".parallel")) {
    if (!$('.parallel [data-m="' + target + '"]')) {
      const chosen = txAll(".parallel .message").find(
        (el) => el.dataset.receipt === params.get("target"),
      );
      if (chosen) syncPoint(+chosen.dataset.m);
      return;
    }
    syncPoint(target);
    const selected = $(".isCurrent");
    if (msg && matchMedia("(max-width:760px)").matches && selected)
      reveal(target - 1, true);
    return;
  }
  if (
    !evidence &&
    !params.has("pair") &&
    trace.messages.length <= 4 &&
    !compact()
  ) {
    const item = $('.message[data-m="' + target + '"]');
    if (item && item.getBoundingClientRect().bottom <= innerHeight) {
      syncPoint(target);
      item.focus({ preventScroll: true });
      return;
    }
  }
  if (evidence && !msg) {
    syncPoint(target);
    if (!narrowReader())
      positionEvidence($('.message[data-m="' + target + '"]'));
  } else reveal(target - 1, true);
}
// Keep the preceding turn visible when the pair fits above the fold.
function positionEvidence(message) {
  const scroller = message.closest(".investigation .transcript");
  if (!scroller) return false;
  const before = message.previousElementSibling;
  let anchor = message;
  const tools = $(".readerTools")?.offsetHeight || 0;
  const room = narrowReader()
    ? innerHeight - $("header").offsetHeight - 55
    : scroller.clientHeight;
  const fits = (el) =>
    message.getBoundingClientRect().bottom -
      el.getBoundingClientRect().top +
      tools <=
    room;
  if (
    before?.classList.contains("message") &&
    before.dataset.sid === message.dataset.sid &&
    fits(before)
  )
    anchor = before;
  const title = anchor.previousElementSibling;
  if (title?.classList.contains("boundary") && fits(title)) anchor = title;
  if (narrowReader()) {
    const extra = $(".dialogue>.sectionTitle")?.offsetHeight || 0;
    if (
      fits(anchor) ||
      message.getBoundingClientRect().top -
        anchor.getBoundingClientRect().top +
        extra +
        tools +
        160 <
        innerHeight
    ) {
      window.scrollBy(
        0,
        anchor.getBoundingClientRect().top -
          tools -
          extra -
          $("header").offsetHeight -
          8,
      );
      return true;
    }
    return false;
  }
  scroller.style.paddingBottom = "";
  const max = scroller.scrollHeight - scroller.clientHeight;
  if (!max) return true;
  // If the target is close to the end, begin at the first complete turn that fits.
  const inset =
    scroller.getBoundingClientRect().top + tools - scroller.scrollTop;
  const top = (el) => el.getBoundingClientRect().top - inset;
  while (
    anchor.previousElementSibling &&
    top(anchor.previousElementSibling) >= max
  )
    anchor = anchor.previousElementSibling;
  const y = top(anchor);
  if (y > max && y - max < room / 3)
    scroller.style.paddingBottom = Math.ceil(y - max) + "px";
  scroller.scrollTop = y;
  return true;
}

function comparisonPicks({ messages, chats }) {
  const selected = [params.get("target"), params.get("versus")];
  const targets = messages.filter((m) => selected.includes(m.receipt.position));
  return targets.length === 2
    ? targets
    : chats
        .map((_, i) => messages.find((m) => m.session === i + 1))
        .filter(Boolean);
}
function comparisonSummary(picks) {
  if (picks.length !== 2) return "";
  const [a, b] = picks;
  const before = a.publication?.revision,
    after = b.publication?.revision;
  const published =
    before && after && before !== after
      ? `<a href="${linkTo("configuration", { tab: "changes", compare: before, revision: after })}">Published revisions · ${before} → ${after} ↗</a>`
      : "";
  return `<div class="pairedSummary">${duration(b.receipt.timestamp - a.receipt.timestamp)} between receipts · Serving at receipt unknown ${published}</div>`;
}
function parallelThreads(trace, picks) {
  const { chats, messages } = trace;
  const panel = (chosen) => {
    const num = chosen.session,
      chat = chats[num - 1],
      at = chosen.receipt.position;
    const context = messages.flatMap((m, i) => {
      if (chats.length === 1 ? m !== chosen : m.session !== num) return [];
      return [messageMarkup(m, i, m === chosen)];
    });
    const rev = chosen.publication?.revision;
    const published = rev
      ? `<a href="${linkTo("configuration", { revision: rev })}">Published · revision ${rev}</a>`
      : "No publication found";
    return `<section class="comparePanel" data-conversation="${num}" aria-label="Conversation ${num}, receipt ${at}">
      <div class="pairHeader">
        <div class="pairIdentity"><a href="${linkTo("conversations", { id: chat.id, event: at, eventRef: params.get("eventRef") })}">C${num} · ${escapeHTML(chat.id)} ↗</a>
         ${clientLink(clientOf(chat))}</div>
        <div class="pairWhen">Receipt ${at} · ${stamp(chosen.receipt.timestamp, 3)} ${published}</div>
      </div>${context.join("")}
        <button class="showTurns" type="button">Show hidden messages</button></section>`;
  };
  return `<section class="paper parallel" aria-label="Conversation comparison">
    ${picks.map(panel).join("")}</section>`;
}

function showReaderTools(expand) {
  $("#readerTools").hidden = !expand;
  $("#findMessage").setAttribute("aria-expanded", String(expand));
}
document.addEventListener("click", (event) => {
  if (!event.target.closest("#findMessage")) return;
  const expand = $("#readerTools").hidden;
  showReaderTools(expand);
  if (expand) $("#within").focus();
});
document.addEventListener("keydown", (event) => {
  if (!$("#findMessage") || event.metaKey || event.ctrlKey || event.altKey)
    return;
  if (
    event.key === "Escape" &&
    event.target.closest("#readerTools") &&
    !$("#within").value
  ) {
    showReaderTools(false);
    $("#findMessage").focus();
  }
  if (
    event.key === "/" &&
    !event.target.closest("input,textarea,select,[contenteditable]")
  ) {
    event.preventDefault();
    showReaderTools(true);
    $("#within").focus();
  }
});

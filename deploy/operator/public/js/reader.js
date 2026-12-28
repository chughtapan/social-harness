/** @file Links the recorded decisions, deliveries, inferred types and alerts to a conversation’s messages. */
function readerTools(messages, backLink) {
  return `<div class="readerTools">
 ${backLink}<button id="returnTop" aria-label="↑ Top of conversation">↑ Top</button>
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
  return `<div class="observedAlert" id="alert-${escapeHTML(event.position)}" tabindex="-1">
  <div><b>${event.msgId ? "Alert" : "Conversation alert"} · ${escapeHTML(event.signature)}</b> · ${stamp(event.timestamp)}</div>
  <p>${escapeHTML(event.reason)}</p>
  ${event.messageType ? typeLabel(event.messageType) : escapeHTML(event.norm || "")}
 </div>`;
}
function messageMarkup(m, pos) {
  const { receipt, decision, delivery, runs, alerts, role, text } = m;
  const { id, fields } = receipt.message;
  const blocked = decision?.type === "firewall.blocked";
  const decisionLabel = blocked
    ? "Blocked"
    : decision
      ? "Allowed"
      : "No decision recorded";
  const inference = runs
    .map((run) => {
      const types =
        run.messageTypes.map(typeLabel).join(", ") || "No matching type";
      const elapsed = (run.timestamp - delivery.timestamp) / 1000;
      return `<dt>Inferred</dt><dd>${types}</dd>
   <dt>Run recorded</dt><dd>${stamp(run.timestamp, 3)} · ${elapsed.toFixed(3)} s from delivery</dd>`;
    })
    .join("");
  return `<article class="message ${role}" id="event-${pos}" data-sid="1" data-pos="${pos}" data-m="${pos + 1}" tabindex="-1">
  <div class="byline"><b>${who[role]}</b>
   <span class="outcome${blocked ? " blocked" : ""}">${decisionLabel}</span>
   ${/\*\*[^*\n]+\*\*|\x60[^\x60\n]+\x60/.test(text) ? `<button class="sourceToggle" aria-label="Original text of M${pos + 1}" aria-pressed="false">Original</button>` : ""}
   ${stampMarkup(0, pos, pos + 1)}
  </div>
  <div class="bodyText">${presentMessage(escapeHTML(text))}</div>
  <dl class="facts">
   ${
     blocked
       ? `<dt>Rule</dt><dd>${escapeHTML(decision.rule)}</dd>
    <dt>Feedback</dt><dd>${decision.feedback.map(escapeHTML).join("<br>")}</dd>`
       : ""
   }
   ${typeLabel(fields) ? `<dt>Message type</dt><dd>${typeLabel(fields)}</dd>` : ""}
   ${inference || (fields.type === "say" ? "<dt>Inferred</dt><dd>No run recorded</dd>" : "")}
  </dl>
  ${alerts.map(alertDetails).join("")}
  <details class="source"><summary>${escapeHTML(id)} · ${stamp(receipt.timestamp)} · ${delivery ? "Delivered by harness" : "No delivery recorded"}</summary>
   ${[receipt, decision, delivery, ...runs, ...alerts].filter(Boolean).map(record).join("")}
  </details>
 </article>`;
}
function record(event) {
  return `<details data-position="${escapeHTML(event.position)}" data-type="${escapeHTML(event.type)}"><summary>${escapeHTML(event.type)} · ${escapeHTML(event.position)}</summary></details>`;
}
function attachRecords(events) {
  const records = new Map(events.map((event) => [event.position, event]));
  $(".paper").addEventListener(
    "toggle",
    ({ target }) => {
      if (
        !target.open ||
        !target.hasAttribute("data-position") ||
        target.querySelector("pre")
      )
        return;
      const pre = document.createElement("pre");
      pre.textContent = JSON.stringify(
        records.get(target.dataset.position),
        null,
        2,
      );
      target.append(pre);
    },
    true,
  );
}
function conversation({ id, events }) {
  const { messages, other } = collectMessages(events);
  const client = events.find((e) => e.client)?.client;
  const identity = client
    ? [client.clientId, client.userId, client.agentId]
        .filter(Boolean)
        .map(escapeHTML)
        .join(" · ")
    : "";
  const back = `<a class="traceBack" href="${listUrl()}">← ${pages[view].title}</a>`;
  // The viewer indexes messages by their order, not by adapter ID.
  logs = [messages.map((m, j) => [1, j + 1, j, m.role, m.text])];
  positions = [messages.map((_, j) => j)];
  const times = messages.map((m) => m.receipt.timestamp);
  clocks = [[Math.min(...times), times]];
  const marks = messages.map((m) => (m.alerts.length ? "Alert" : null));
  return `<div class="reading full" data-trace="0">
  <div class="titleRow"><div><h1>${escapeHTML(id)}</h1><div class="subline">${identity} · ${plural(messages.length, "message")}</div></div>
   <div class="tools">${stamp(events[0].timestamp)}</div></div>
  ${timeline(0, marks)}
  ${messages.length ? readerTools(messages, back) : back}
  <section class="paper" aria-label="Recorded conversation">
   ${other.map(alertDetails).join("")}
   ${messages.map(messageMarkup).join("") || "<p>No messages recorded.</p>"}
   <details class="source"><summary>All events (${events.length})</summary>${events.map(record).join("")}</details>
  </section>
  <div class="tools between"><button id="top">Back to start</button></div></div>`;
}

function locateMessage() {
  initDesk();
  const event = params.get("event");
  const target = event && document.getElementById("alert-" + event);
  if (target) {
    const message = target.closest(".message");
    if (message) syncPoint(+message.dataset.m);
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: "center" });
    return;
  }
  if (event && /^\d+$/.test(event)) {
    const entry = document.querySelector(`.message [data-position="${event}"]`);
    if (entry) {
      reveal(Number(entry.closest(".message").dataset.pos), true);
      return;
    }
  }
  const msg = Number(params.get("msg"));
  if (params.get("q") && $("#within")) {
    $("#within").value = params.get("q");
    highlight();
    updatePlot();
  }
  if (positions[0][msg - 1] !== undefined) reveal(msg - 1, true);
  else if (hits.length) reveal(hits[0]);
  else if (params.has("filter")) {
    const eventType = params.get("filter");
    const match = txAll(".message").find((el) =>
      txAll("[data-type]", el).some(
        (record) => record.dataset.type === eventType,
      ),
    );
    if (match && +match.dataset.pos > 0) reveal(+match.dataset.pos);
  }
}

/** @file Compares event timestamps without changing the order in which records were stored. */
function attachRecords(events) {
  const records = new Map(events.map((event) => [event.position, event]));
  $(".paper").addEventListener(
    "toggle",
    ({ target }) => {
      const event = records.get(target.dataset.position);
      if (!target.open || !event || target.querySelector("pre")) return;
      const pre = document.createElement("pre");
      pre.textContent = JSON.stringify(event, null, 2);
      target.append(pre);
    },
    true,
  );
}
function record(event) {
  return `<details data-position="${escapeHTML(event.position)}" data-type="${escapeHTML(event.type)}"><summary>${escapeHTML(event.type)}</summary></details>`;
}
function eventSummary(e) {
  switch (e.type) {
    case "monitoring.type-inference-run":
      return (
        e.messageTypes.map((t) => typeLink(t)).join(", ") || "No matching type"
      );
    case "firewall.blocked":
      return [e.rule, ...e.feedback].map(escapeHTML).join(" · ");
    case "monitoring.alert":
      return `<a class="alertLink" href="${linkTo("alerts", { id: e.conversationId, event: e.position })}">${escapeHTML(e.signature)} ↗</a>`;
    case "conversation.message-received":
      return (
        senderLabel(e.message.sender) + " · " + typeLabel(e.message.fields)
      );
    default:
      return "";
  }
}
function messageIndex(messages) {
  const index = new Map();
  messages.forEach((m, i) => {
    for (const event of [
      m.receipt,
      m.decision,
      m.delivery,
      ...m.runs,
      ...m.alerts,
    ]) {
      if (event) index.set(event.position, i + 1);
    }
  });
  return index;
}
function eventLog({ events, messages, chats }) {
  const index = messageIndex(messages);
  const selected =
    index.get(params.get("record")) ||
    index.get(params.get("at")) ||
    Number(params.get("msg"));
  const selectedItem = messages[selected - 1];
  const only = selectedItem && params.has("only");
  const visible = only
    ? events.filter((e) => index.get(e.position) === selected)
    : events;
  const origin =
    visible.find((e) => e.position === params.get("origin")) || visible[0];
  const low = visible.reduce((min, e) => Math.min(min, e.timestamp), Infinity);
  const high = visible.reduce(
    (max, e) => Math.max(max, e.timestamp),
    -Infinity,
  );
  const locationOf = (e) => (e.timestamp - low) / Math.max(high - low, 1);
  const ref = locationOf(origin);
  const label = "event " + origin.position;
  const reset =
    origin === visible[0]
      ? ""
      : `<a href="${path(view, { origin: null })}">Reset</a>`;
  const scope = selectedItem
    ? `<a class="eventScope" href="${path(view, { only: only ? null : "message", at: selectedItem.receipt.position, origin: null })}">${only ? "Show all" : "M" + selected + " only"}</a>`
    : "";
  const warning = visible.some(
    (e, i) => i > 0 && e.timestamp < visible[i - 1].timestamp,
  );
  const rows = visible
    .map((e) => {
      const m = index.get(e.position),
        item = messages[m - 1];
      const link = path(view, {
        record: e.position,
        msg: m || null,
        at: item?.receipt.position || null,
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
          item?.receipt.position,
        );
      const back = m
        ? `<a class="mTag" href="${path(view, { ...selectionFor(m, item.receipt.position), layout: outsidePair ? "time" : params.get("layout"), reveal: 1 })}">${tag} M${m}</a>`
        : tag || "—";
      const note =
        e === origin ? "Reference" : duration(e.timestamp - origin.timestamp);
      const x = locationOf(e);
      const tone =
        e.type === "monitoring.alert" ? "hasAlert" : item?.role || "";
      const detail = eventSummary(e);
      return `<div class="logRow ${tone}" id="stored-${e.position}" data-msg="${m || ""}" tabindex="-1">
      <a href="${link}" class="logNumber">${e.position}</a>${shortTime(e.timestamp, 3)}
      <a class="relative" href="${path(view, { origin: e.position })}" title="Set event ${e.position} as the time reference" ${e === origin ? 'aria-current="true"' : ""} aria-label="${note} from ${label}. Set event ${e.position} as reference">${note}</a>
      <span class="eventScale" aria-hidden="true" style="--place:${pc(x)};--since:${pc(Math.min(x, ref))};--distance:${pc(Math.abs(x - ref))}"><i></i></span>
      <div class="eventDetail">${record(e)}${detail ? `<div class="eventFact">${detail}</div>` : ""}</div>
      <span class="atMessage" title="${escapeHTML(e.conversationId)}">${back}</span></div>`;
    })
    .join("");
  return `<section class="paper log" aria-label="Stored events" style="--reference:${pc(ref)}">
    <div class="logClock"><div class="logLegend">
      <div><span>${only ? `M${selected} · ${visible.length} of ${events.length} events · ` : ""}Stored order · UTC</span><span>Time from <b>${label}</b> ${reset}</span>${scope}</div>
      <span class="logHint">Select a time difference to change the reference.${warning ? " Timestamps differ from stored order." : ""}</span>
    </div>
    <div class="logHead"><span>Event</span><span>Recorded · UTC</span><span>From ${origin.position}</span><span class="spanScale">${duration(high - low)} range</span><span>Event type</span><span>Message</span></div></div>
    ${rows}</section>`;
}

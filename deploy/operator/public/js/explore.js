/** @file Shows filtered messages, Client Agents, conversations and stored events. */
const resultGroups = {
  conversations: {
    title: "Conversations",
    unit: "conversation",
    table: conversationTable,
  },
  messages: { title: "Messages", unit: "message", table: messageTable },
  types: { title: "Message types", unit: "message type", table: typeTable },
  clients: { title: "Clients", unit: "Client Agent", table: clientTable },
  events: { title: "Events", unit: "event", table: eventTable },
};
function resultGroup() {
  const group = params.get("group");
  return Object.hasOwn(resultGroups, group) ? group : "conversations";
}
const queryFields = [
  "q",
  "sender",
  "result",
  "delivery",
  "alerts",
  "run",
  "norm",
  "kind",
  "client",
  "conversation",
  "after",
  "eventRef",
  "messageQ",
  ...rangeFields,
];
function refinements(data) {
  const tags = [];
  function chip(text, clear) {
    tags.push(
      `<a class="chip" aria-label="Remove ${escapeHTML(text)}" href="${nextQuery(clear)}">${escapeHTML(text)} <span aria-hidden="true">×</span></a>`,
    );
  }
  if (params.has("kind")) {
    chip(`${params.get("norm")} / ${params.get("kind")}`, {
      norm: null,
      kind: null,
    });
  }
  if (view !== "alerts" && params.has("client")) {
    const c = JSON.parse(params.get("client"));
    chip([c.clientId, c.userId, c.agentId].filter(Boolean).join(" · "), {
      client: null,
    });
  }
  if (params.has("conversation"))
    chip(params.get("conversation"), { conversation: null });
  if (params.has("after"))
    chip(
      "After delivery " +
        params.get("after") +
        (data?.afterAt
          ? " · " +
            new Date(data.afterAt)
              .toISOString()
              .replace("T", " ")
              .replace("Z", " UTC")
          : ""),
      {
        after: null,
        eventRef: null,
      },
    );
  if (params.has("eventRef"))
    tags.push(
      `<a class="alertLink" href="${linkTo("alerts", { event: params.get("eventRef") })}">Alert ${escapeHTML(params.get("eventRef"))} ↗</a>`,
    );
  if (params.has("delivery"))
    chip(params.get("delivery") === "yes" ? "Delivered" : "No delivery", {
      delivery: null,
    });
  if (params.has("signature"))
    chip(params.get("signature"), { signature: null });
  if (data?.linked) {
    if (params.has("messageQ"))
      chip("Message · " + params.get("messageQ"), { messageQ: null });
    for (const [field, label, options] of menus) {
      const item = options.find(([value]) => value === params.get(field));
      if (item) chip(label + " · " + item[1], { [field]: null });
    }
  }
  const problem = conflictingFilters()
    ? `<div class="filterConflict" role="status">These filters exclude the selected message type. <a href="${nextQuery({ norm: null, kind: null })}">Remove the type filter</a> or <a href="${nextQuery({ run: null })}">clear the type status filter</a>.</div>`
    : "";
  return (
    (tags.length ? `<div class="chips">${tags.join("")}</div>` : "") + problem
  );
}
function conflictingFilters() {
  return (
    params.has("kind") &&
    ["empty", "absent", "undelivered", "untyped"].includes(params.get("run"))
  );
}
const typeStatuses = {
  typed: "With a type",
  empty: "No match",
  absent: "No check recorded",
  undelivered: "Undelivered text",
  untyped: "No type supplied",
};
const menus = [
  [
    "sender",
    "Sender",
    [
      ["", "Both sides"],
      ["client", "Client"],
      ["server", "Server"],
    ],
  ],
  [
    "result",
    "Firewall",
    [
      ["", "Any result"],
      ...Object.entries(resultLabels),
      ["unknown", "No result"],
    ],
  ],
  [
    "run",
    "Type status",
    [
      ["", "All messages"],
      ...Object.entries(typeStatuses),
      ["recorded", "Check recorded"],
      ["matched", "Text with a match"],
    ],
  ],
  [
    "alerts",
    "Alert",
    [
      ["", "Any"],
      ["yes", "With alert"],
      ["no", "No alert"],
    ],
  ],
];
function messageFilters(data) {
  const active = menus.filter(([field]) => params.has(field)).length;
  const expanded = active > 0;
  return `<form class="filters messageSearch" role="search">${searchBox("Message, type, agent or ID")}
    <button type="button" id="filters" aria-expanded="${expanded}" aria-controls="filterFields">${icon("tracks")} Filters${active ? " · " + active : ""}</button>
    <div id="filterFields" ${expanded ? "" : "hidden"}>${menus.map((m) => selectMenu(...m)).join("")}</div>
    ${buttons()}</form>${refinements(data)}`;
}
main.addEventListener("click", (event) => {
  const button = event.target.closest("#filters");
  if (!button) return;
  const fields = $("#filterFields");
  fields.hidden = !fields.hidden;
  button.setAttribute("aria-expanded", String(!fields.hidden));
});
function resultCount(data, word) {
  return countText(data.total) + " " + word + (data.total === 1 ? "" : "s");
}
function messageQuery() {
  if (view !== "investigate") return {};
  const args = pickParams([...queryFields, "pin", "pinAt"]);
  if (params.get("group") === "events") {
    args.q = args.messageQ || null;
    delete args.messageQ;
  }
  return args;
}
function navGroups() {
  const selected = resultGroup();
  const messages = messageQuery();
  const events = { ...messages, messageQ: messages.q || null, q: null };
  const links = Object.entries(resultGroups).map(([group, { title }]) => {
    const args = group === "events" ? events : messages;
    const current = selected === group;
    const url = current ? listUrl() : linkTo("investigate", { group, ...args });
    const label =
      group === "types"
        ? `<span class="wideLabel">${title}</span><span class="stackLabel">Types</span>`
        : title;
    return `<a href="${url}" aria-label="${title}" ${current ? 'aria-current="page"' : ""}>${label}</a>`;
  });
  return `<div class="tabs resultGroups" role="navigation" aria-label="Investigate by">${links.join("")}</div>`;
}
const noRows = "No matches. Change the time range or reset the filters.";
function messageTypeCell(row) {
  const types = typeLinks(row.message_types);
  if (types) return types;
  return `<span class="muted">${typeStatuses[row.type_status] || "—"}</span>`;
}
function messageTable(items) {
  const q = params.get("q") || "";
  const rows = items.map((r) => {
    const url = messageUrl(r, { pin: null, pinAt: null });
    const prompt = `<a class="preview" href="${url}">${textPreview(r, q, 240)}</a>`;
    const feedback = r.feedback?.length
      ? `<div class="detail">Feedback · ${textPreview({ body: r.feedback.join(" · ") }, q)}</div>`
      : "";
    const ids = `<div class="ids">${formatText(r.id, q)} · ${formatText(r.mid, q)}</div>${compareLink(r)}`;
    const alerts = (r.alert_ids || [])
      .map(
        (id) =>
          `<a class="alertLink" href="${linkTo("alerts", { event: id, id: r.id })}">Alert ${escapeHTML(id)}</a>`,
      )
      .join(" ");
    return [
      shortTime(r.ms, 3),
      senderLabel(r.sender),
      prompt + feedback + ids,
      clientLink(r.client),
      messageTypeCell(r),
      resultLabel(r.result) +
        `<div class="detail">${r.delivered ? "Delivered" : "No delivery"}</div>` +
        (alerts ? `<div>${alerts}</div>` : ""),
    ];
  });
  return table(
    [
      "Received · UTC",
      "Sender",
      "Message",
      "Client Agent",
      "Message type",
      "Firewall",
    ],
    rows,
    noRows,
    "messagesTable",
    3,
  );
}
function conversationTable(items) {
  const q = params.get("q") || "";
  return table(
    [
      "Conversation",
      "First matching message",
      "Messages",
      "From server",
      "Blocked",
      "With a type",
      "Last · UTC",
    ],
    items.map((r) => {
      const u = messageUrl(r, { pin: null, pinAt: null });
      const compare = compareLink(r);
      return [
        `<a href="${u}">${formatText(r.id, q)} ↗</a><div class="detail">${clientLink(r.client)}</div><div class="detail">${r.closed ? "Closed · " : ""}${compare}</div>`,
        `<a class="preview" href="${u}">${senderLabel(r.sender)} · ${textPreview(r, q)}</a>`,
        `${r.received}${r.alerts ? `<div class="detail"><a class="alertLink" href="${linkTo("alerts", { conversation: r.id })}">${plural(r.alerts, "alert")}</a></div>` : ""}`,
        r.replies,
        r.blocked,
        r.typed,
        shortTime(r.latest),
      ];
    }),
    noRows,
    "conversationsTable",
    3,
  );
}
function clientTable(items) {
  return table(
    [
      "Client Agent",
      "Conversations",
      "Messages",
      "From server",
      "Blocked",
      "Type checks",
      "With alert",
      "Latest · UTC",
    ],
    items.map((r) => {
      const args = { ...messageQuery(), client: clientKey(r.client) };
      const messages = messageResults(args);
      return [
        `<a href="${messages}">${identity(r.client)}</a>`,
        `<a href="${linkTo("investigate", args)}">${r.conversations}</a>`,
        `<a href="${messages}">${r.received}</a>`,
        r.replies,
        r.blocked,
        r.runs,
        r.alerted,
        shortTime(r.latest),
      ];
    }),
    noRows,
    "clientTable",
    3,
  );
}
function typeCounts(summary) {
  if (!summary?.messages) return "";
  const filters = messageQuery();
  const checked = ["recorded", "matched"].includes(filters.run);
  const groups = Object.entries(typeStatuses).map(([status, label]) => {
    if (!summary[status]) return "";
    const run = checked && status === "typed" ? "matched" : status;
    const url = messageResults({ ...filters, run });
    return `<a href="${url}"><strong>${countText(summary[status])}</strong> ${label}</a>`;
  });
  return `<div class="coverage"><b>${plural(summary.messages, "message")}</b>${groups.join("")}</div>`;
}
function typeTable(items) {
  return table(
    [
      "Message type",
      "Messages",
      "Client",
      "Server",
      "Client Agents",
      "Conversations",
      "Latest · UTC",
    ],
    items.map((t) => {
      const type = { norm: t.norm, type: t.kind };
      const dest = typeUrl(type);
      return [
        typeLink(type, dest),
        `<a href="${dest}">${countText(t.received)}<span class="countUnit">${t.received === 1 ? "message" : "messages"}</span></a>`,
        t.received - t.replies,
        t.replies,
        t.clients,
        t.conversations,
        shortTime(t.latest),
      ];
    }),
    "No message types in this selection.",
    "typeTable",
    2,
  );
}
function eventTable(items) {
  return table(
    ["Event", "Time · UTC", "Event type", "Conversation", "Message ID", "Data"],
    items.map((r) => {
      const u = messageUrl(r, {
        panel: "events",
        storedEvent: r.event,
        only: "event",
      });
      return [
        `<a href="${u}">${r.event}</a>`,
        shortTime(r.ms, 3),
        `<a class="eventType" href="${u}">${escapeHTML(r.kind)}</a>`,
        escapeHTML(r.id),
        escapeHTML(r.mid || "—"),
        r.signature
          ? `<a class="alertLink" href="${linkTo("alerts", { event: r.event, id: r.id })}">${escapeHTML(r.signature)}</a>`
          : r.inferred
            ? typeLinks(r.inferred) ||
              '<span class="muted">No matching type</span>'
            : r.feedback?.length
              ? formatText(r.feedback.join(" · "), params.get("q") || "")
              : textPreview(r, params.get("q") || ""),
      ];
    }),
    noRows,
    "eventTable",
    3,
  );
}
function eventFilters(data) {
  const menu = [["", "All events"], ...data.events.map((k) => [k, k])];
  return `<form class="filters" role="search">${searchBox("Event number, text or ID")}${selectMenu("eventType", "Event type", menu)}${buttons()}</form>${refinements(data)}`;
}
function investigate(data, before, previous) {
  const group = resultGroup();
  const { unit, table: renderTable } = resultGroups[group];
  const filtered = queryFields.some((key) => params.has(key));
  return (
    heading(pages[view].title, resultCount(data, unit), rangePicker()) +
    comparePeriod(before, previous, data.total) +
    navGroups() +
    (group === "events" ? eventFilters(data) : messageFilters(data)) +
    comparing() +
    (group === "types" ? typeCounts(data.coverage) : "") +
    (group === "conversations" && filtered
      ? '<div class="tableMeta">Message counts reflect filters · Alerts cover the whole conversation</div>'
      : "") +
    (data.linked
      ? '<div class="tableMeta">Events linked to matching messages · Time range applies to message events</div>'
      : "") +
    (conflictingFilters() ? "" : renderTable(data.items)) +
    pagination(data)
  );
}
function comparisonPin() {
  const group = params.has("pinAt") ? "messages" : "conversations";
  return resultGroup() === group ? params.get("pin") : null;
}
function comparing() {
  const id = comparisonPin(),
    event = params.get("pinAt");
  if (!id) return "";
  const item = event ? "message event " + escapeHTML(event) + " in " : "";
  return `<div class="pinned" role="status">Comparing with ${item}<b>${escapeHTML(id)}</b>
    · Choose Compare on another ${event ? "message" : "conversation"}.
    <a href="${path(view, { pin: null, pinAt: null })}">Cancel</a></div>`;
}
function compareLink(r) {
  const pin = comparisonPin(),
    first = params.get("pinAt");
  const candidate = resultGroup() === "messages" ? r.event : null;
  if (pin === r.id && first === candidate)
    return '<span class="selectedRow">Selected for comparison</span>';
  const u = pin
    ? messageUrl(r, {
        pin: null,
        pinAt: null,
        pair: pin,
        versus: first,
        target: candidate,
      })
    : path(view, { pin: r.id, pinAt: candidate });
  const label = pin ? "Compare →" : "Compare…";
  return `<a class="compareLink" href="${u}" aria-label="Compare ${candidate ? "message event " + candidate : "conversation " + escapeHTML(r.id)}">${icon("compare")} ${label}</a>`;
}

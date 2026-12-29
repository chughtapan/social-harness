/** @file Shows filtered messages, Client Agents, conversations and stored events. */
const groupNames = {
  messages: "Messages",
  types: "Message types",
  clients: "Clients",
  events: "Events",
};
const queryFields = [
  "q",
  "sender",
  "result",
  "delivery",
  "alerts",
  "run",
  "source",
  "norm",
  "kind",
  "client",
  "conversation",
  "after",
  "eventRef",
  "messageQ",
  "pin",
  "pinAt",
  ...rangeFields,
];
function refinements(data) {
  const tags = [];
  function chip(text, clear) {
    tags.push(
      `<a class="chip" aria-label="Remove ${escapeHTML(text)}" href="${nextQuery(clear)}">${escapeHTML(text)} <span aria-hidden="true">×</span></a>`,
    );
  }
  if (params.has("source")) {
    chip(
      `${typeSource(params.get("source"))} · ${params.get("norm")} / ${params.get("kind")}`,
      { source: null, norm: null, kind: null },
    );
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
    ? `<div class="filterConflict" role="status">A type from the harness requires a match. <a href="${nextQuery({ source: null, norm: null, kind: null })}">Remove the type filter</a> or <a href="${nextQuery({ run: null })}">clear the type check filter</a>.</div>`
    : "";
  return (
    (tags.length ? `<div class="chips">${tags.join("")}</div>` : "") + problem
  );
}
function conflictingFilters() {
  return (
    params.get("source") === "inferred" &&
    ["empty", "absent"].includes(params.get("run"))
  );
}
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
      ["firewall.allowed", "Allowed"],
      ["firewall.blocked", "Blocked"],
      ["unknown", "No result"],
    ],
  ],
  [
    "run",
    "Type check",
    [
      ["", "All messages"],
      ["recorded", "Check recorded"],
      ["matched", "Type matched"],
      ["empty", "No match"],
      ["absent", "No check recorded"],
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
  const args = pickParams(queryFields);
  if (params.get("group") === "events") {
    args.q = args.messageQ || null;
    delete args.messageQ;
  }
  return args;
}
function navGroups() {
  const selected = params.get("group") || "messages";
  const messages = messageQuery();
  const events =
    selected === "events"
      ? { ...pickParams([...queryFields, "eventType"]) }
      : { ...messages, messageQ: messages.q || null, q: null };
  return `<div class="tabs">${Object.entries(groupNames)
    .map(([group, title]) => {
      const args = group === "events" ? events : messages;
      return `<a href="${linkTo("explore", { ...args, group })}" ${selected === group ? 'aria-current="page"' : ""}>${title}</a>`;
    })
    .join("")}</div>`;
}
const noRows = "No matches. Change the time range or reset the filters.";
function inferenceCell(row) {
  if (row.run) {
    if (row.inferred.length)
      return row.inferred.map((t) => typeLink(t)).join(" · ");
    return '<span class="muted">No matching type</span>';
  }
  return row.absent ? "No check recorded" : "—";
}
function messageTable(items) {
  const q = params.get("q") || "";
  const rows = items.map((r) => {
    const url = messageUrl(r, { pin: null, pinAt: null });
    const prompt = `<a class="preview" href="${url}">${textPreview(r, q, 240)}</a>`;
    const feedback = r.feedback?.length
      ? `<div class="detail">Feedback · ${textPreview({ body: r.feedback.join(" · ") }, q)}</div>`
      : "";
    const record = `<div class="ids">${formatText(r.id, q)} · ${formatText(r.mid, q)}</div>${compareLink(r)}`;
    const alerts = (r.alert_ids || [])
      .map(
        (id) =>
          `<a class="alertLink" href="${linkTo("alerts", { event: id, id: r.id })}">Alert ${escapeHTML(id)}</a>`,
      )
      .join(" ");
    return [
      shortTime(r.ms, 3),
      senderLabel(r.sender),
      prompt + feedback + record,
      clientLink(r.client),
      typeLink({ norm: r.norm, type: r.kind }, "declared"),
      resultLabel(r.result) +
        `<div class="detail">${r.delivered ? "Delivered" : "No delivery"}</div>`,
      inferenceCell(r) + (alerts ? `<div>${alerts}</div>` : ""),
    ];
  });
  return table(
    [
      "Received · UTC",
      "Sender",
      "Message",
      "Client Agent",
      "Type from sender",
      "Firewall",
      "Harness match",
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
      "Type matches",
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
        `${r.runs - r.empty}<div class="detail">${plural(r.runs, "check")}</div>`,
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
      return [
        `<a href="${linkTo("explore", args)}">${identity(r.client)}</a>`,
        `<a href="${linkTo("conversations", args)}">${r.conversations}</a>`,
        `<a href="${linkTo("explore", args)}">${r.received}</a>`,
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
  const { messages, matched, absent } = summary;
  const groups = [
    ["matched", matched, "Matched by harness"],
    ["empty", messages - matched - absent, "No match"],
    ["absent", absent, "No check recorded"],
  ];
  const link = ([run, n, label]) => {
    const value = `<strong>${countText(n)}</strong> ${label}`;
    return n
      ? `<a href="${linkTo("explore", { ...messageQuery(), run })}">${value}</a>`
      : `<span>${value}</span>`;
  };
  return `<div class="coverage"><b>${plural(messages, "delivered text message")}</b>${groups.map(link).join("")}</div>`;
}
function typeTable(items) {
  return table(
    [
      "Source",
      "Message type",
      "Messages",
      "Client",
      "Server",
      "Client Agents",
      "Conversations",
      "Latest · UTC",
    ],
    items.map((t, i) => {
      const dest = linkTo("explore", {
        ...messageQuery(),
        source: t.source,
        norm: t.norm,
        kind: t.kind,
      });
      return [
        t.source === items[i - 1]?.source
          ? `<span class="repeatSource">${typeSource(t.source)}</span>`
          : typeSource(t.source),
        `<a class="typeRef" href="${dest}">${typeLabel({ norm: t.norm, type: t.kind })}</a>`,
        `<a href="${dest}">${countText(t.received)}<span class="countUnit">${t.received === 1 ? "message" : "messages"}</span></a>`,
        t.received - t.replies,
        t.replies,
        t.clients,
        t.conversations,
        shortTime(t.latest),
      ];
    }),
    noRows,
    "typeTable",
    3,
  );
}
function eventTable(items) {
  return table(
    ["Event", "Time · UTC", "Event type", "Conversation", "Message ID", "Data"],
    items.map((r) => {
      const u = messageUrl(r, {
        panel: "events",
        record: r.event,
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
            ? r.inferred.map((t) => typeLink(t)).join(", ") ||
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
function explore(data, before, previous) {
  const group = params.get("group") || "messages";
  const renderers = {
    messages: messageTable,
    clients: clientTable,
    types: typeTable,
    events: eventTable,
  };
  return (
    heading(
      "Explore",
      resultCount(
        data,
        {
          clients: "Client Agent",
          types: "message type",
          messages: "message",
          events: "event",
        }[group],
      ),
      rangePicker(),
    ) +
    comparePeriod(before, previous, data.total) +
    navGroups() +
    (group === "events" ? eventFilters(data) : messageFilters(data)) +
    (group === "messages" ? comparing() : "") +
    (group === "types" ? typeCounts(data.coverage) : "") +
    (data.linked
      ? '<div class="tableMeta">Events linked to matching messages · Time range applies to receipt</div>'
      : "") +
    (conflictingFilters() ? "" : renderers[group](data.items)) +
    pagination(data)
  );
}
function conversations(data, before, previous) {
  return (
    heading("Conversations", resultCount(data, "conversation"), rangePicker()) +
    comparePeriod(before, previous, data.total) +
    messageFilters(data) +
    comparing() +
    `<div class="tableMeta"><span>${params.has("q") || menus.some(([k]) => params.has(k)) || params.has("source") ? "Matching messages · alerts across the conversation" : ""}</span><a href="${linkTo("explore", pickParams(queryFields))}">View messages ${icon("arrow")}</a></div>` +
    (conflictingFilters() ? "" : conversationTable(data.items)) +
    pagination(data)
  );
}

function comparing() {
  const id = params.get("pin"),
    event = params.get("pinAt");
  if (!id) return "";
  const item = event ? "receipt " + escapeHTML(event) + " in " : "";
  return `<div class="pinned" role="status">Comparing with ${item}<b>${escapeHTML(id)}</b>
    · Choose Compare on another ${event ? "message" : "conversation"}.
    <a href="${path(view, { pin: null, pinAt: null })}">Cancel</a></div>`;
}
function compareLink(r) {
  const pin = params.get("pin"),
    first = params.get("pinAt");
  const candidate = view === "explore" ? r.event : null;
  if (pin === r.id && first === candidate)
    return '<span class="selectedRow">Selected for comparison</span>';
  if (pin === r.id && !first) return "";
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
  return `<a class="compareLink" href="${u}" aria-label="Compare ${candidate ? "receipt " + candidate : "conversation " + escapeHTML(r.id)}">${label}</a>`;
}

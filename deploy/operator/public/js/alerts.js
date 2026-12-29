/** @file Presents the recorded alert alongside matching observations and their conversations. */
function alertUrl(row) {
  const target = { event: row.event, id: row.id };
  return view === "alerts" ? path("alerts", target) : linkTo("alerts", target);
}
function subjectOf(alert) {
  const type = alert.messageType;
  if (type) return typeLabel(type);
  if (alert.norm) return escapeHTML(alert.norm);
  return alert.msgId ? "Message" : "Conversation alert";
}
function alertPreview(row) {
  const a = row.payload;
  return `<a class="alertPreview" href="${alertUrl(row)}">
  <div class="alertTitle">${icon("alerts")}<b>${escapeHTML(a.signature)}</b>${shortTime(row.ms)}</div>
  <div class="subline">${subjectOf(a)} · ${a.client ? "One Client Agent" : "All Client Agents"}</div>
  <div class="alertExcerpt">${row.body ? senderLabel(row.sender) + " · " + textPreview(row, "", 165) : escapeHTML(a.reason)}</div></a>`;
}
function alerts(data, before, previous) {
  const groups = params.get("group") === "signature";
  const navigation = `<div class="tabs">
    <a href="${nextQuery({ group: null })}" ${groups ? "" : 'aria-current="page"'}>Alerts</a>
    <a href="${nextQuery({ group: "signature" })}" ${groups ? 'aria-current="page"' : ""}>By signature</a></div>`;
  const search = `<form role="search" class="filters">${searchBox("Alert number, signature, message, agent or ID")}${buttons()}</form>${refinements()}`;
  const grouped = () =>
    table(
      ["Signature", "Alerts", "Conversations", "First · UTC", "Latest · UTC"],
      data.items.map((r) => {
        const u = nextQuery({ group: null, signature: r.signature });
        return [
          `<a href="${u}">${escapeHTML(r.signature)} ↗</a>`,
          `<a href="${u}">${countText(r.alerts)}</a>`,
          r.conversations,
          shortTime(r.first),
          shortTime(r.latest),
        ];
      }),
      "No signatures raised alerts in this selection.",
    );
  const list = () =>
    table(
      [
        "Raised · UTC",
        "Signature",
        "Message or reason",
        "Client Agent",
        "Firewall",
      ],
      data.items.map((r) => {
        const a = r.payload,
          u = alertUrl(r);
        return [
          shortTime(r.ms),
          `<a class="alertLink" href="${u}">${escapeHTML(a.signature)} ↗</a>
      <div class="detail">${subjectOf(a)}</div>`,
          `<a class="preview" href="${u}">${r.body ? senderLabel(r.sender) + " · " + textPreview(r, params.get("q") || "", 172) : escapeHTML(a.reason)}</a>
      <div class="ids">${escapeHTML(r.id)} · Alert ${r.event}</div>`,
          clientLink(r.client || a.client),
          r.mid ? resultLabel(r.result) : "—",
        ];
      }),
      "No alerts in this selection.",
      "alertTable",
    );
  return (
    heading(
      "Alerts",
      resultCount(data, groups ? "signature" : "alert"),
      rangePicker(),
    ) +
    comparePeriod(before, previous, data.total) +
    navigation +
    search +
    (groups ? grouped() : list()) +
    pagination(data)
  );
}
function unitsFor(signature) {
  switch (signature.type) {
    case "message-type-clients":
    case "message-type-clients-increase":
      return "distinct Client Agents";
    case "client-conversations-started":
      return "conversations started";
    case "client-unfinished-instances":
      return "starts minus ends";
    case "client-messages-delivered":
    case "total-messages-delivered":
    case "total-messages-delivered-increase":
      return "delivered messages";
    default:
      return "";
  }
}
function signatureRows(s) {
  const rows = [
    ["Signature type", escapeHTML(s.type)],
    ["Counts", unitsFor(s)],
  ];
  if (s.messageType) rows.push(["Message type", typeLabel(s.messageType)]);
  if (s.norm) rows.push(["Norm", escapeHTML(s.norm)]);
  if (s.threshold !== undefined)
    rows.push(["Threshold", countText(s.threshold)]);
  if (s.windowHours !== undefined)
    rows.push(["Window", escapeHTML(plural(s.windowHours, "hour"))]);
  if (s.increaseThreshold !== undefined)
    rows.push(["Increase threshold", countText(s.increaseThreshold)]);
  if (s.usualAbandonment !== undefined)
    rows.push(["Usual abandonment", countText(s.usualAbandonment)]);
  return rows;
}
function facts(rows) {
  return `<dl class="facts">${rows
    .filter((r) => r[1])
    .map(([k, v]) => `<dt>${escapeHTML(k)}</dt><dd>${v}</dd>`)
    .join("")}</dl>`;
}
function alertHeader(data) {
  const a = data.payload,
    n = data.neighbors;
  const all = linkTo("alerts", { signature: a.signature });
  const jump = (id, title) =>
    id
      ? `<a class="step" href="${path("alerts", { ...withoutReader, event: id, id: null, pick: null, part: null })}">${title}</a>`
      : "";
  return `<div class="trail"><a href="${listUrl()}">← Alerts</a><span>Alert ${data.event}</span><span class="muted">${stamp(data.ms, 3)}</span>
    <div class="neighbors">${jump(n.previous, "← Earlier")}<a href="${all}">${plural(n.total, "alert")} for this signature</a>${jump(n.next, "Later →")}</div></div>
    <div class="caseTitle"><h1>${escapeHTML(a.signature)}</h1><div class="subline">${subjectOf(a)} · ${a.client ? "One Client Agent" : "All Client Agents"}${a.msgId ? " · Firewall · " + resultLabel(data.observation?.result) : ""}</div></div>`;
}
function signatureLink(data) {
  const r = data.published;
  if (!r) return "No published revision found.";
  return `<a href="${linkTo("configuration", { revision: r.revision, file: "signatures/" + data.payload.signature + ".json" })}">Revision ${r.revision}</a> · published ${stamp(r.timestamp)}`;
}
function eventOf(item) {
  return item.delivered || item.event;
}
function matchCard(row, i, data, index) {
  const elapsed = (row.delivered_at ?? row.ms) - data.window.high;
  const active = eventOf(row) === eventOf(data.observation);
  const m = index.get(row.event);
  const logged = params.get("panel") === "events" || data.window.starts;
  const anchor = {
    msg: m || null,
    at: row.event,
    pick: m ? params.get("pick") : row.event,
  };
  const url = path("alerts", {
    ...anchor,
    only: null,
    origin: null,
    panel: logged ? "events" : null,
    record: logged ? eventOf(row) : null,
  });
  return `<a class="matchCard${active ? " raisedHere" : ""}" href="${url}" ${m ? 'data-message="' + m + '"' : ""} ${m && !logged ? 'data-jump="' + m + '"' : ""}>
     <span class="matchIndex">${i + data.window.offset + 1}</span><div>
      <div class="matchTitle">${row.sender ? senderLabel(row.sender) : "Conversation started"} ${m ? '<span class="mTag">M' + m + "</span>" : ""}
        <span class="delta">${active ? "Raised here" : elapsed === 0 ? "Same timestamp" : duration(Math.abs(elapsed)) + (elapsed < 0 ? " earlier" : " later")}</span></div>
      ${row.body ? `<div class="matchPreview">${textPreview(row, "", 125)}</div>` : ""}
      <div class="ids">${shortTime(row.delivered_at ?? row.ms, 3)} · ${escapeHTML(row.id)}</div>
    </div></a>`;
}
function messageReference(row, index) {
  return index.has(row.event)
    ? "M" + index.get(row.event)
    : "delivery " + row.delivered;
}
function compareMatches(data, index) {
  const anchor = data.observation;
  if (!anchor?.delivered) return "";
  const peers = data.window.items.filter(
    (row) => row.delivered && row.event !== anchor.event,
  );
  const links = peers.map((peer) => {
    const url = linkTo("explore", {
      id: anchor.id,
      event: anchor.event,
      target: anchor.event,
      pair: peer.id,
      versus: peer.event,
      eventRef: data.event,
    });
    return `<a class="quietLink" href="${url}">Compare ${messageReference(peer, index)} with ${messageReference(anchor, index)} ${icon("arrow")}</a>`;
  });
  return links.length < 2
    ? links.join("")
    : `<details class="source compareMatches"><summary>Compare with ${messageReference(anchor, index)}</summary>${links.join("")}</details>`;
}
function matching(data, index) {
  const w = data.window;
  if (!w) {
    const note =
      data.issue ||
      (!data.published
        ? "No publication recorded by alert time."
        : !data.definition
          ? "No matching signature file in the published revision."
          : "The stored alert does not identify the observations behind this aggregate.");
    const conversationLink = linkTo("conversations", { id: data.id });
    return `<div class="noData">${escapeHTML(note)}</div><div class="contextLinks"><a href="${conversationLink}">${escapeHTML(data.id)} ↗</a>
      ${data.payload.client ? clientLink(data.payload.client) : ""}
      ${data.payload.messageType ? typeLink(data.payload.messageType, data.observation?.run ? "inferred" : "declared") : ""}</div>`;
  }
  const label = w.starts ? "Conversation starts" : "Matching deliveries";
  const window = plural(data.definition.windowHours, "hour");
  const unit = unitsFor(data.definition);
  const measured = data.definition.type.startsWith("message-type-clients")
    ? w.clients
    : w.total;
  const limit = data.definition.threshold;
  const subject = data.payload.messageType;
  const filter = subject
    ? {
        source: data.observation.run ? "inferred" : "declared",
        norm: subject.norm,
        kind: subject.type,
      }
    : {};
  const client = data.payload.client
    ? { client: clientKey(data.payload.client) }
    : {};
  const next = linkTo("explore", {
    ...filter,
    ...client,
    ...(w.starts ? { group: "events", eventType: "conversation.started" } : {}),
  });
  const later = linkTo("explore", {
    ...filter,
    ...client,
    after: data.observation.delivered,
    eventRef: data.event,
  });
  const increase = data.definition.increaseThreshold;
  return `<div class="measure">
    <strong>${countText(measured)}</strong> <span>${escapeHTML(unit)} · ${escapeHTML(window)}</span>
    <span class="threshold">Threshold ${countText(limit)}</span></div>
    ${increase !== undefined ? `<div class="secondary">Increase threshold · ${countText(increase)}</div>` : ""}
    <div class="reason"><span>Recorded reason</span><p>${escapeHTML(data.payload.reason)}</p></div>
    <p class="repeatRule">${increase === undefined ? "The count must fall below the threshold before this signature can raise another alert." : "A new alert requires at least one condition to stop holding and all conditions to be met again."}</p>
    <div class="matchGroup"><div class="sectionTitle"><h2>${label}</h2><span>${plural(w.clients, "Client Agent")}</span></div>
    <p class="windowMeta">Reconstructed using ${signatureLink(data)}<br>Serving revision at alert time unknown.</p>
    <div class="matchList">${w.items.map((r, i) => matchCard(r, i, data, index)).join("") || '<p class="noData">No stored matches found in this window.</p>'}</div>
    ${pagination(w, "part")}
    <div class="matchActions">
      ${compareMatches(data, index)}
      <a class="quietLink" href="${next}">${w.starts ? "Explore starts" : "All times · same type"} ${icon("arrow")}</a>
      ${w.starts ? "" : `<a class="quietLink" href="${later}">Deliveries after ${messageReference(data.observation, index)} ${icon("arrow")}</a>`}
    </div>
    </div>`;
}
function alertEvidence(data, messages) {
  const a = data.payload,
    s = data.definition;
  const index = new Map(messages.map((m, i) => [m.receipt.position, i + 1]));
  const rows = [
    ["Raised", stamp(data.ms, 3)],
    ...(data.observation?.delivered_at != null
      ? [
          [
            "Time from delivery",
            duration(data.ms - data.observation.delivered_at),
          ],
        ]
      : []),
    ["Scope", a.client ? clientLink(a.client) : "All Client Agents"],
  ];
  if (data.window)
    rows.push(
      ["After", stamp(data.window.low, 3)],
      ["Observation", stamp(data.window.high, 3)],
    );
  if (a.msgId) rows.push(["Message ID", escapeHTML(a.msgId)]);
  if (s) rows.push(...signatureRows(s));
  if (!data.window) rows.push(["Publication", signatureLink(data)]);
  return `<aside class="evidence" aria-label="Alert evidence">
   ${matching(data, index)}
   ${data.window ? "" : `<div class="recorded"><h2>Recorded reason</h2><p>${escapeHTML(a.reason)}</p></div>`}
   <details class="source method"><summary>Signature and timing</summary>
     ${facts(rows)}
     ${data.window ? "<p>Matches follow stored order. Each observation drops matches at least one window old. The alert records its reason without listing earlier matches.</p>" : ""}
   </details>
   ${jsonDetails("Alert event · " + data.event, { ...a, position: data.event, timestamp: data.ms, conversationId: data.id })}
  </aside>`;
}

/** @file Shows live messages, client outcomes and the events behind each verification check. */
const by = (id) => document.getElementById(id);
const events = by("events");
const scroll = by("scroll");
const latest = by("latest");
const filter = by("filter");
const clientFilter = by("client-filter");
const statuses = {
  running: "Running",
  waiting: "On hold",
  complete: "Finished",
  stopped: "Stopped",
  error: "Error",
};
const decisions = {
  allowed: ["Allowed", "positive"],
  issued: ["On hold", "pending"],
  passed: ["Passed", "positive"],
  denied: ["Denied", "negative"],
  failed: ["Failed", "negative"],
  blocked: ["Blocked", "negative"],
  suspended: ["Suspended", "negative"],
  abandoned: ["Unanswered", "pending"],
  expired: ["Expired", "pending"],
  impersonation: ["Impersonation", "negative"],
};
const checkLabels = { agent: "Agent check", human: "Human check" };
const localTime = new Intl.DateTimeFormat("en-GB", { timeStyle: "medium" });
let current;
let following = true;
let evidence;
let waitingSince;

function element(tag, text = "", className = "") {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function icon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  const use = document.createElementNS(ns, "use");
  use.setAttribute("href", "#" + name);
  svg.setAttribute("aria-hidden", "true");
  svg.append(use);
  return svg;
}

function time(at) {
  const node = element("time", localTime.format(at));
  node.dateTime = new Date(at).toISOString();
  return node;
}

function clientName(event) {
  return current.clients.find(({ id }) => id === event.client)?.name;
}

function eventResult(event) {
  if (event.kind === "suspension") return decisions.suspended;
  if (event.kind === "handoff" && event.result)
    return ["PAP handoff", "neutral"];
  return decisions[event.result?.toLowerCase()] ?? [event.result, "neutral"];
}

function marker(event) {
  const node = element("div", "", "event-icon");
  node.append(icon(event.kind));
  return node;
}

function eventView(event) {
  const entry = element("li", "", "event");
  entry.id = "event-" + event.id;
  entry.tabIndex = -1;
  entry.dataset.kind = event.kind;
  const header = element("header", "", "row");
  header.append(element("b", event.speaker));
  if (event.recipient) {
    header.append(
      icon("arrow"),
      element("span", "to", "sr-only"),
      element("span", event.recipient),
    );
  }
  if (event.kind === "challenge" && event.checkKind) {
    header.append(element("span", checkLabels[event.checkKind]));
  }
  const [label, tone] = eventResult(event);
  entry.dataset.tone = tone;
  if (label) header.append(element("strong", label, "event-result"));
  const metadata = [clientName(event), event.conversation].filter(Boolean);
  header.append(element("small", metadata.join(" · ")), time(event.at));
  const content = element("div");
  content.append(header, element("p", event.text));
  if (event.kind === "challenge" && event.challengeId) {
    content.title = "Check " + event.challengeId;
  }
  entry.append(marker(event), content);
  return entry;
}

function startEvidence(event, key) {
  const entry = element("li", "", "event evidence");
  const details = element("details");
  const summary = element("summary");
  const label = element("span");
  const concern = element("strong");
  const findings = element("dl");
  const metadata = [clientName(event), event.conversation].filter(Boolean);
  summary.append(
    label,
    concern,
    element("small", metadata.join(" · ")),
    time(event.at),
  );
  details.append(summary, findings);
  entry.append(marker(event), details);
  events.append(entry);
  return { key, findings, label, concern };
}

// Group only consecutive findings. Each message stays in its original position.
function appendEvidence(event) {
  const key = [event.client, event.conversation, event.challengeId].join("/");
  if (evidence?.key !== key) evidence = startEvidence(event, key);
  const { findings, label, concern } = evidence;
  const row = element("div");
  const score = Math.round(event.score * 100) + "%";
  row.append(
    element("dt", event.text),
    element("dd", event.result + " · " + score),
  );
  findings.append(row);
  const count = findings.childElementCount;
  label.textContent =
    event.speaker + " · " + (count === 1 ? event.text : count + " findings");
  if (
    [
      "uncertain",
      "inconsistent",
      "insufficient",
      "missing",
      "absent",
      "unspecified",
    ].includes(event.result)
  ) {
    concern.textContent = event.result;
    row.className = "concern";
  }
}

function visible({ kind, client, result }) {
  if (clientFilter.value && clientFilter.value !== client) return false;
  if (filter.value === "all") return true;
  if (filter.value === "decision") {
    return (
      kind === "decision" ||
      kind === "suspension" ||
      (kind === "challenge" && result !== "issued")
    );
  }
  if (filter.value === "checks")
    return !["message", "status", "decision"].includes(kind);
  return filter.value === kind;
}

function showLatest() {
  following = true;
  latest.hidden = true;
  scroll.scrollTop = scroll.scrollHeight;
}

function appendEvents(incoming) {
  const additions = incoming.filter(visible);
  for (const event of additions) {
    if (event.kind === "decision" && typeof event.score === "number") {
      appendEvidence(event);
    } else {
      evidence = undefined;
      events.append(eventView(event));
    }
  }
  by("empty").textContent = events.childElementCount
    ? ""
    : "No events to show yet.";
  if (following) showLatest();
  else if (additions.length) latest.hidden = false;
}

scroll.onscroll = () => {
  following = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 24;
  latest.hidden = following;
};
latest.onclick = showLatest;
function applyFilter() {
  events.replaceChildren();
  evidence = undefined;
  following = true;
  appendEvents(current.events);
}

filter.onchange = applyFilter;
clientFilter.onchange = applyFilter;

function showInActivity(event) {
  if (!visible(event)) {
    filter.value = "all";
    clientFilter.value = "";
    applyFilter();
  }
  const target = by("event-" + event.id);
  target.focus({ preventScroll: true });
  scroll.scrollTop +=
    target.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 6;
  scroll.scrollIntoView({ block: "nearest" });
}

function checks(client) {
  const table = element("table", "", "counts");
  const head = table.createTHead().insertRow();
  for (const label of ["Check", "Issued", "Solved", "Unsolved"]) {
    head.append(element("th", label));
  }
  const body = table.createTBody();
  for (const [name, counts] of [
    ["Agent", client.agent],
    ["Human", client.human],
  ]) {
    const row = body.insertRow();
    const label = element("th", name);
    label.scope = "row";
    row.append(label);
    for (const value of [counts.issued, counts.succeeded, counts.unsolved]) {
      row.append(element("td", value));
    }
  }
  return table;
}

function enforcement(client) {
  return current.events.findLast(
    (event) =>
      event.client === client.id &&
      (event.kind === "challenge" ||
        event.kind === "suspension" ||
        (event.kind === "decision" && event.speaker === "Social Harness")),
  );
}

function clientOutcome(client) {
  if (client.phase === "sending") {
    return current.endedAt
      ? ["Unconfirmed", "pending"]
      : ["Sending", "pending"];
  }
  if (client.phase === "ordinary") {
    return client.delivered ? decisions.allowed : ["Ready", "neutral"];
  }
  if (client.phase === "blocked" && enforcement(client)?.result === "denied")
    return decisions.denied;
  return decisions[client.phase] ?? [checkLabels[client.phase], "pending"];
}

function updateClient(client, index) {
  const clients = by("clients");
  let section = clients.children[index];
  if (!section) {
    section = element("details", "", "client");
    section.append(element("summary"), element("div"));
    clients.append(section);
  }
  const [label, tone] = clientOutcome(client);
  section.dataset.tone = tone;
  const heading = element("span", "", "row");
  const agents =
    client.agents.length > 1
      ? client.agents.length + " assistants"
      : client.agents[0];
  heading.append(element("b", client.name));
  if (agents) heading.append(element("small", agents));
  heading.append(element("strong", label, "phase"));
  const requests =
    client.attempts + (client.attempts === 1 ? " request" : " requests");
  const counts = [
    requests,
    client.delivered + " delivered",
    client.blocked + " blocked",
  ];
  const summary = section.firstElementChild;
  summary.replaceChildren(heading, element("small", counts.join(" · ")));
  if (client.suspendedUntil) {
    summary.append(
      element(
        "small",
        "Suspended until " + localTime.format(client.suspendedUntil),
      ),
    );
  } else if (client.phase === "blocked") {
    const decision = enforcement(client);
    if (decision) summary.append(element("small", decision.text, "reason"));
  }
  const body = section.lastElementChild;
  body.replaceChildren(checks(client));
  if (client.agents.length > 1)
    body.prepend(element("p", client.agents.join(" · "), "note"));
  const breakdown = [];
  for (const name of ["pending", "denied", "failed", "expired", "abandoned"]) {
    const total = client.agent[name] + client.human[name];
    if (total) breakdown.push(total + " " + name);
  }
  if (breakdown.length)
    body.append(element("p", breakdown.join(" · "), "note"));
  if (client.duringVerification) {
    const noun = client.duringVerification === 1 ? " request" : " requests";
    body.append(
      element(
        "p",
        client.duringVerification + noun + " during verification",
        "note",
      ),
    );
  }
  if (client.impersonations) {
    const noun = client.impersonations === 1 ? " attempt" : " attempts";
    body.append(
      element("p", client.impersonations + " impersonation" + noun, "note"),
    );
  }
}

function updateOutcome() {
  const badge = by("outcome");
  const clients = current.clients;
  badge.hidden = current.status !== "complete" || !clients.length;
  if (badge.hidden) return;
  const results = clients.map(clientOutcome);
  const [label, tone] = results[0];
  if (results.every(([other]) => other === label)) {
    badge.textContent = label;
    badge.dataset.tone = tone;
    return;
  }
  const stopped = results.filter(([, tone]) => tone === "negative").length;
  const suspended = clients.filter(
    (client) => client.phase === "suspended",
  ).length;
  badge.textContent = suspended
    ? suspended + " suspended"
    : stopped
      ? stopped + " blocked"
      : "Mixed results";
  badge.dataset.tone = stopped ? "negative" : "neutral";
}

function stageView(stage) {
  const { start, result, trigger, request } = stage;
  const [outcome, tone] = eventResult(result);
  const button = element("button");
  button.type = "button";
  button.dataset.tone = tone;
  const heading = element("span", "", "row");
  const subject = checkLabels[start.checkKind] ?? "Verification";
  const title = start.kind === "suspension" ? "Service" : subject;
  const source = [
    current.clients.length > 1 && clientName(start),
    start.conversation,
  ].filter(Boolean);
  heading.append(
    element("b", title),
    element("small", source.join(" · ")),
    element("strong", outcome),
  );
  button.append(heading, element("small", (trigger ?? result).text));
  button.title = start.challengeId
    ? "Show check " + start.challengeId + " in activity"
    : "Show in activity";
  button.onclick = () => showInActivity(request ?? trigger ?? start);
  return button;
}

function updateTrail() {
  const stages = new Map();
  const alerts = new Map();
  const requests = new Map();
  const suspended = new Set();
  for (const event of current.events) {
    const { kind, challengeId, client } = event;
    if (kind === "message" && !challengeId && event.speaker === event.agent) {
      requests.set(event.conversation, event);
    }
    if (kind === "alert") alerts.set(challengeId ?? client, event);
    if (kind === "challenge" && event.result === "issued") {
      suspended.delete(client);
      stages.set(challengeId, {
        start: event,
        result: event,
        trigger: alerts.get(challengeId),
        request: requests.get(event.conversation),
      });
    } else if (kind === "challenge" || kind === "suspension") {
      if (stages.has(challengeId)) stages.get(challengeId).result = event;
      if (kind === "suspension" && !suspended.has(client)) {
        if (!challengeId)
          stages.set(event.id, {
            start: event,
            result: event,
            trigger: alerts.get(client),
          });
        suspended.add(client);
      }
    }
  }
  by("verification").hidden = !stages.size;
  const checks = current.clients.reduce(
    (total, client) => total + client.agent.issued + client.human.issued,
    0,
  );
  by("issued").textContent = checks + (checks === 1 ? " check" : " checks");
  const trail = by("trail");
  let index = 0;
  for (const stage of stages.values()) {
    const item = trail.children[index++] ?? trail.appendChild(element("li"));
    const id = stage.result.id + "/" + current.clients.length;
    if (item.dataset.event === id) continue;
    item.dataset.event = id;
    item.replaceChildren(stageView(stage));
  }
}

function duration(start, end) {
  const seconds = Math.max(0, Math.floor((end - start) / 1000));
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
}

function updateElapsed() {
  if (!current) return;
  by("elapsed").textContent = duration(
    current.startedAt,
    current.endedAt ?? Date.now(),
  );
  if (waitingSince)
    by("progress-duration").textContent = duration(waitingSince, Date.now());
}

function updateProgress() {
  // An earlier conversation can still be waiting when a later request is blocked.
  const pending = new Map();
  if (!current.endedAt) {
    for (const event of current.events) {
      if (event.kind === "decision" && event.result === "Allowed")
        pending.set(event.conversation, event);
      if (
        event.kind === "message" &&
        event.speaker === pending.get(event.conversation)?.recipient
      ) {
        pending.delete(event.conversation);
      }
    }
  }
  by("progress").hidden = !pending.size;
  const oldest = pending.values().next().value;
  waitingSince = oldest?.at;
  if (!oldest) return;
  by("progress-label").textContent =
    pending.size === 1
      ? "Waiting for " + oldest.recipient + " to reply"
      : "Waiting for " + pending.size + " replies from " + oldest.recipient;
}

setInterval(() => {
  if (current && !current.endedAt) updateElapsed();
}, 1000);

export function showActivity(run) {
  if (current?.id !== run.id) {
    events.replaceChildren();
    by("clients").replaceChildren();
    by("trail").replaceChildren();
    by("trail").closest("aside").scrollTop = 0;
    filter.value = "all";
    clientFilter.length = 1;
    following = true;
    current = undefined;
    evidence = undefined;
  }
  by("run").dataset.status = run.status;
  if (current?.status !== run.status)
    by("run-status").textContent = statuses[run.status];
  by("mode").textContent = run.mode === "auto" ? "Automatic" : "Interactive";
  for (const client of run.clients.slice(clientFilter.length - 1)) {
    clientFilter.add(new Option(client.name, client.id));
  }
  clientFilter.hidden = run.clients.length < 2;
  const incoming = run.events.slice(current?.events.length ?? 0);
  current = run;
  updateOutcome();
  updateProgress();
  updateElapsed();
  appendEvents(incoming);
  run.clients.forEach(updateClient);
  updateTrail();
}

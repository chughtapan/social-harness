/** @file Shows live messages, client outcomes and the events behind each verification check. */
import { timeLeft } from "./review.js";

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
  unconfirmed: ["Unconfirmed", "pending"],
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
const prompts = {
  browser: "Complete the browser check",
  intent: "Describe what you asked your assistant to do",
  clarifyIntent: "Clarify your original request",
  decision: "Stop this request or give a reason to send it as written",
  clarify: "Clarify why this message should be sent",
};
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

function metadata(event) {
  const line = element("small", "", "metadata");
  const name = clientName(event);
  if (name) line.append(element("span", name, "owner"));
  if (event.conversation) line.append(element("span", event.conversation));
  line.append(time(event.at));
  return line;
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
      element("span", " to ", "sr-only"),
      element("span", event.recipient),
    );
  }
  if (event.kind === "challenge" && event.checkKind) {
    header.append(element("span", checkLabels[event.checkKind]));
  }
  const [label, tone] = eventResult(event);
  entry.dataset.tone = tone;
  if (label) header.append(element("strong", label, "event-result"));
  header.append(metadata(event));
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
  summary.append(label, concern, metadata(event));
  details.append(summary, findings);
  details.ontoggle = () => {
    if (details.open) details.scrollIntoView({ block: "nearest" });
  };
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
    element("dd", event.result + " · score " + score),
  );
  findings.append(row);
  const count = findings.childElementCount;
  label.textContent =
    event.speaker + " · " + (count === 1 ? event.text : count + " findings");
  if (
    [
      "uncertain",
      "inconsistent",
      "different",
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

const channels = {
  parent:
    "PAP messages the assistant sent or received. The customer’s replies travel separately in the direct conversation.",
  direct:
    "PAP messages relayed by the assistant for the customer. The browser check and form labels appear only on the page. The salon doesn’t receive these replies.",
};

function chatMessage(message, index) {
  const personal = message.channel === "direct";
  const participant = personal ? clientName(message) : message.agent;
  const incoming = message.sender === "service";
  return {
    ...message,
    id: "pap-" + index,
    kind: "message",
    speaker: incoming ? "Social Harness" : participant,
    recipient: incoming ? participant : "Social Harness",
    result: message.type === "message" ? undefined : message.type,
  };
}

function visible({ kind, client, result, channel }) {
  if (clientFilter.value && clientFilter.value !== client) return false;
  if (channels[filter.value]) return channel === filter.value;
  if (filter.value === "all") return true;
  if (filter.value === "decision") {
    return (
      kind === "decision" ||
      kind === "suspension" ||
      (kind === "challenge" && result !== "issued")
    );
  }
  return (
    filter.value === "checks" &&
    !["message", "status", "decision"].includes(kind)
  );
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
  appendActivity();
}

function appendActivity(previous) {
  const channel = channels[filter.value];
  by("channel").textContent = channel ?? "";
  if (!channel)
    return appendEvents(current.events.slice(previous?.events.length ?? 0));
  const start = previous?.messages?.length ?? 0;
  const messages = current.messages ?? [];
  appendEvents(messages.slice(start).map((m, i) => chatMessage(m, start + i)));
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
    return current.endedAt ? decisions.unconfirmed : ["Sending", "pending"];
  }
  if (client.phase === "ordinary") {
    return client.delivered ? decisions.allowed : ["Ready", "neutral"];
  }
  if (client.phase === "blocked" && enforcement(client)?.result === "denied")
    return decisions.denied;
  if (Object.hasOwn(decisions, client.phase)) return decisions[client.phase];
  if (Object.hasOwn(checkLabels, client.phase))
    return [checkLabels[client.phase], "pending"];
  return ["Unknown", "neutral"];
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
  const outstanding = [];
  if (client.inFlight) outstanding.push(client.inFlight + " awaiting reply");
  if (client.unconfirmed) outstanding.push(client.unconfirmed + " unconfirmed");
  if (outstanding.length)
    summary.append(element("small", outstanding.join(" · "), "outstanding"));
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

function stageView(stage, previous) {
  const { start, state, trigger, request } = stage;
  const [outcome, tone] = eventResult(state);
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
  const changed =
    request &&
    previous?.request &&
    previous.request.text !== request.text &&
    (previous.state.result === "passed" ||
      previous.trigger?.text === trigger?.text);
  const detail = changed ? "“" + request.text + "”" : (trigger ?? state).text;
  button.append(heading, element("small", detail));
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
    const chat = client + "/" + event.conversation;
    if (kind === "message" && !challengeId && event.speaker === event.agent) {
      requests.set(chat, event);
    }
    if (kind === "alert") alerts.set(challengeId ?? client, event);
    if (kind === "challenge" && event.result === "issued") {
      suspended.delete(client);
      stages.set(challengeId, {
        start: event,
        state: event,
        trigger: alerts.get(challengeId),
        request: requests.get(chat),
      });
    } else if (kind === "challenge" || kind === "suspension") {
      if (stages.has(challengeId)) stages.get(challengeId).state = event;
      if (kind === "suspension" && !suspended.has(client)) {
        if (!challengeId)
          stages.set(event.id, {
            start: event,
            state: event,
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
  const previous = new Map();
  let human;
  let index = 0;
  for (const stage of stages.values()) {
    if (stage.start.checkKind === "human" && stage.state.result === "issued")
      human = stage.start;
    const item = trail.children[index++] ?? trail.appendChild(element("li"));
    const id = stage.state.id + "/" + current.clients.length;
    if (item.dataset.event !== id) {
      item.dataset.event = id;
      item.replaceChildren(stageView(stage, previous.get(stage.start.client)));
    }
    previous.set(stage.start.client, stage);
  }
  updateTransfer(human);
}

// An observer of an automatic run only receives the recorded events.
function updateTransfer(human) {
  const { review, status } = current;
  const active = status === "running" || status === "waiting";
  const pending = review
    ? review.step !== "result"
    : status === "waiting" && human;
  by("transfer").hidden = !active || !pending;
  by("inspect").hidden = !review || status !== "waiting";
  if (by("transfer").hidden) return;
  const customer = (human && clientName(human)) || "Customer";
  const label = !review
    ? "Automatic check · Keep the tab that started this visit open"
    : status === "waiting"
      ? customer + " · " + (prompts[review.step] ?? prompts.clarify)
      : customer + " · Checking your response…";
  if (by("transfer-label").textContent !== label)
    by("transfer-label").textContent = label;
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
  by("transfer-duration").textContent =
    current.status === "waiting" && current.review
      ? timeLeft(current.review.expiresAt)
      : "";
}

const operations = {
  list_services: "Services",
  list_staff: "Stylists",
  "list_services+list_staff": "Services and stylists",
  quote_price: "Price quote",
  reply: "Draft reply",
  failed: "Unfinished draft",
};

function updateTimings() {
  const timings = current.timings ?? [];
  const rows = by("timings");
  by("drafts").hidden = !timings.length;
  for (const { operation, durationMs } of timings.slice(
    rows.childElementCount,
  )) {
    const row = element("div");
    row.append(
      element("dt", operations[operation] ?? "Salon lookup"),
      element("dd", (durationMs / 1000).toFixed(1) + " s"),
    );
    rows.append(row);
  }
}

function updateProgress() {
  // An earlier conversation can still be waiting when a later request is blocked.
  const pending = new Map();
  if (!current.endedAt) {
    for (const event of current.events) {
      const chat = event.client + "/" + event.conversation;
      if (event.kind === "decision" && event.result === "Allowed")
        pending.set(chat, event);
      if (
        event.result?.toLowerCase() === "unconfirmed" ||
        (event.kind === "message" &&
          event.speaker === pending.get(chat)?.recipient)
      ) {
        pending.delete(chat);
      }
    }
  }
  const count = current.clients.reduce(
    (total, client) => total + client.inFlight,
    0,
  );
  const oldest = count ? pending.values().next().value : undefined;
  by("progress").hidden = !oldest;
  waitingSince = oldest?.at;
  if (!oldest) return;
  const last = current.timings?.at(-1);
  let message = "Waiting for " + oldest.recipient + " to reply";
  if (count > 1)
    message = "Waiting for " + count + " replies from " + oldest.recipient;
  else if (
    last &&
    last.at >= oldest.at &&
    current.clients.length === 1 &&
    current.scenario !== "fanout"
  ) {
    if (last.operation === "quote_price")
      message = "Juniper Lane is preparing a price quote";
    else if (last.operation.includes("list_"))
      message = "Juniper Lane is checking its service menu and staff";
    else if (last.operation === "failed")
      message = "Waiting for the receptionist to finish the reply";
  }
  by("progress-label").textContent = message;
}

setInterval(() => {
  if (current && !current.endedAt) updateElapsed();
}, 1000);

export function showActivity(run) {
  if (current?.id !== run.id) {
    events.replaceChildren();
    by("clients").replaceChildren();
    by("trail").replaceChildren();
    by("drafts").open = false;
    by("timings").replaceChildren();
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
  events.classList.toggle("multiple", run.clients.length > 1);
  const previous = current;
  current = run;
  updateOutcome();
  run.clients.forEach(updateClient);
  updateTrail();
  updateTimings();
  updateProgress();
  updateElapsed();
  appendActivity(previous);
}

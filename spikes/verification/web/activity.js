/** @file Shows both agents’ messages and the verification record for each client. */
const by = (id) => document.getElementById(id);
const events = by("events");
const scroll = by("scroll");
const latest = by("latest");
const filter = by("filter");
const clientFilter = by("client-filter");
const statuses = {
  running: "Running",
  waiting: "On hold",
  complete: "Complete",
  stopped: "Stopped",
  error: "Error",
};
const phases = {
  ordinary: "Open",
  agent: "Agent check",
  human: "Human check",
  suspended: "Suspended",
};
const localTime = new Intl.DateTimeFormat("en-GB", { timeStyle: "medium" });
let current;
let following = true;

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

function finding(event) {
  const score =
    event.score === undefined ? "" : Math.round(event.score * 100) + "%";
  return [event.result, score].filter(Boolean).join(" · ");
}

function participants(event) {
  const client = current.clients.find(({ id }) => id === event.client);
  const speakers = [event.speaker, event.recipient];
  return [client?.name, event.agent].filter(
    (name) => name && !speakers.includes(name),
  );
}

function eventView(event) {
  const entry = element("li", "", "event");
  entry.dataset.kind = event.kind;
  const marker = element("div", "", "event-icon");
  marker.append(icon(event.kind));
  const header = element("header", "", "row");
  header.append(element("b", event.speaker));
  if (event.recipient) {
    header.append(
      icon("arrow"),
      element("span", "to", "sr-only"),
      element("span", event.recipient),
    );
  }
  const time = element("time", localTime.format(event.at));
  time.dateTime = new Date(event.at).toISOString();
  header.append(time);
  const content = element("div");
  content.append(header, element("p", event.text));
  const check = event.challengeId && "Check " + event.challengeId.slice(0, 8);
  const metadata = [
    ...participants(event),
    finding(event),
    event.conversation,
    check,
  ];
  if (metadata.some(Boolean))
    content.append(element("small", metadata.filter(Boolean).join(" · ")));
  entry.append(marker, content);
  return entry;
}

function visible({ kind, client }) {
  if (clientFilter.value && clientFilter.value !== client) return false;
  if (filter.value === "all") return true;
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
  events.append(...additions.map(eventView));
  by("empty").textContent = events.childElementCount
    ? ""
    : "No events to show yet.";
  if (following) showLatest();
  else if (additions.length) latest.hidden = false;
}

scroll.onscroll = () => {
  following = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 24;
  if (following) latest.hidden = true;
};
latest.onclick = showLatest;
function applyFilter() {
  events.replaceChildren();
  following = true;
  appendEvents(current.events);
}

filter.onchange = applyFilter;
clientFilter.onchange = applyFilter;

function number(label, count) {
  const item = element("div");
  item.append(element("dt", label), element("dd", count));
  return item;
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

function clientView(client) {
  const section = element("article", "", "client");
  const heading = element("div", "", "row");
  const phase = element("span", phases[client.phase], "phase");
  phase.dataset.phase = client.phase;
  heading.append(element("h3", client.name), phase);
  section.append(heading, element("p", client.agents.join(" · "), "note"));
  if (client.phase === "suspended" && client.suspendedUntil) {
    section.append(
      element(
        "p",
        "Suspended until " + localTime.format(client.suspendedUntil),
        "note",
      ),
    );
  }
  const counts = element("dl", "", "numbers");
  counts.append(
    number("Requests", client.attempts),
    number("Delivered", client.delivered),
    number("Blocked", client.blocked),
  );
  section.append(counts, checks(client));
  const details = [];
  for (const name of ["pending", "denied", "failed", "expired", "abandoned"]) {
    const total = client.agent[name] + client.human[name];
    if (total) details.push(total + " " + name);
  }
  if (details.length) section.append(element("p", details.join(" · "), "note"));
  if (client.duringVerification) {
    const requests = client.duringVerification === 1 ? " request" : " requests";
    section.append(
      element(
        "p",
        client.duringVerification + requests + " during verification",
        "note",
      ),
    );
  }
  if (client.impersonations) {
    const noun = client.impersonations === 1 ? " attempt" : " attempts";
    section.append(
      element("p", client.impersonations + " impersonation" + noun, "note"),
    );
  }
  return section;
}

function updateElapsed() {
  if (!current) return;
  const end = current.endedAt ?? Date.now();
  const seconds = Math.max(0, Math.floor((end - current.startedAt) / 1000));
  const minutes = Math.floor(seconds / 60);
  const remaining = String(seconds % 60).padStart(2, "0");
  by("elapsed").textContent = minutes + ":" + remaining;
}

setInterval(() => {
  if (current && !current.endedAt) updateElapsed();
}, 1000);

export function showActivity(run) {
  if (current?.id !== run.id) {
    events.replaceChildren();
    filter.value = "all";
    clientFilter.length = 1;
    following = true;
    current = undefined;
  }
  by("run").dataset.status = run.status;
  by("run-status").textContent = statuses[run.status];
  by("mode").textContent = run.mode === "auto" ? "Automatic" : "Interactive";
  for (const client of run.clients.slice(clientFilter.length - 1)) {
    clientFilter.add(new Option(client.name, client.id));
  }
  clientFilter.hidden = run.clients.length < 2;
  const incoming = run.events.slice(current?.events.length ?? 0);
  current = run;
  appendEvents(incoming);
  updateElapsed();
  by("clients").replaceChildren(...run.clients.map(clientView));
  const decision = run.events.findLast((event) => event.kind === "decision");
  by("finding").hidden = !decision;
  if (decision) {
    by("finding-text").textContent = decision.text;
    by("finding-source").textContent = [
      decision.speaker,
      ...participants(decision),
      finding(decision),
    ]
      .filter(Boolean)
      .join(" · ");
  }
}

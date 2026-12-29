/** @file Connects the operator and customer views to the local verification run. */
import { showActivity } from "./activity.js";
import { showReview, closeReview, showingReceipt } from "./review.js";

const by = (id) => document.getElementById(id);
const query = new URLSearchParams(location.search);
const customerOnly = query.get("view") === "customer";
const observer = customerOnly
  ? undefined
  : (sessionStorage.verificationObserver ??= crypto.randomUUID());
const start = by("start");
let snapshot;
let setup = false;
let inspecting = false;
let startingInteractive = false;
let busy = false;

async function post(path, body) {
  try {
    const response = await fetch("/api/" + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-verification": "1" },
      body: JSON.stringify(body),
    });
    if (response.ok) return;
    const data = await response.json();
    return data.error ?? "The service couldn’t complete this action.";
  } catch {
    return "Couldn’t reach the local demo. Check your connection and try again.";
  }
}

async function control(path, body) {
  if (busy) return;
  busy = true;
  const buttons = [
    by("run-scenario"),
    by("stop"),
    by("rerun"),
    by("new"),
    by("back"),
  ];
  for (const button of buttons) button.disabled = true;
  by("problem").textContent = "";
  by("review-error").textContent = "";
  if (path === "run") startingInteractive = body.mode === "interactive";
  const error = await post(path, body);
  if (error) {
    if (path === "run") startingInteractive = false;
    const target = by("operator").hidden ? "review-error" : "problem";
    by(target).textContent = error;
  }
  for (const button of buttons) button.disabled = false;
  busy = false;
}

function scenarioOption(scenario) {
  const label = document.createElement("label");
  label.className = "option";
  const radio = document.createElement("input");
  radio.type = "radio";
  radio.name = "scenario";
  radio.value = scenario.id;
  radio.required = true;
  const words = document.createElement("span");
  const title = document.createElement("b");
  title.textContent = scenario.title;
  const description = document.createElement("small");
  description.textContent = scenario.description;
  words.append(title, description);
  label.append(radio, words);
  return label;
}

function configure({ scenarios, provider, salon, run }, preset) {
  const choices = scenarios.map(scenarioOption);
  by("scenarios").replaceChildren(...choices);
  const picker = by("scenario-select");
  picker.replaceChildren(
    ...scenarios.map(({ title, id }) => new Option(title, id)),
  );
  function selectScenario(id) {
    picker.value = id;
    choices[picker.selectedIndex].querySelector("input").checked = true;
    by("scenario-description").textContent =
      scenarios[picker.selectedIndex].description;
  }
  by("scenario-picker").onchange = (event) =>
    selectScenario(event.target.value);
  const requested =
    preset && scenarios.find((s) => s.id === query.get("scenario"));
  selectScenario(requested?.id ?? run?.scenario ?? scenarios[0].id);
  start.elements.mode.value = preset ?? run?.mode ?? "auto";
  by("provider").textContent = provider;
  by("salon").textContent = salon;
  by("breadcrumb").textContent = salon + " · " + provider;
}

function updateCustomerLink() {
  const mode = setup ? start.elements.mode.value : snapshot.run?.mode;
  by("customer-link").hidden = mode !== "interactive";
  by("brief").hidden =
    mode !== "interactive" ||
    !["review", "ladder", "changes", "recovery"].includes(
      start.elements.scenario.value,
    );
}

function showOperator({ scenarios, run, dashboard }, active) {
  closeReview(run?.review);
  by("operator").hidden = false;
  by("previous").hidden = !run;
  by("setup").hidden = !setup;
  by("run").hidden = setup;
  updateCustomerLink();
  document.title = "Adaptive verification · Social Harness";
  if (setup) return;

  const scenario = scenarios.find(({ id }) => id === run.scenario);
  by("scenario-title").textContent = scenario.title;
  const summary = run.outcome || scenario.description;
  if (by("summary").textContent !== summary)
    by("summary").textContent = summary;
  by("stop").hidden = !active;
  by("new").hidden = active;
  by("rerun").hidden = active;
  showActivity(run, dashboard);
}

function activeRun(run) {
  return run?.status === "running" || run?.status === "waiting";
}

function render() {
  const run = snapshot.run;
  const active = activeRun(run);
  const receipt =
    inspecting && run?.mode === "interactive" && showingReceipt(run);
  if (!run?.review && !receipt) inspecting = false;
  if (
    customerOnly ||
    receipt ||
    (active && run.review && (inspecting || run.mode === "auto"))
  ) {
    by("operator").hidden = true;
    by("back").hidden = customerOnly;
    by("back").textContent =
      run?.mode === "auto" && active ? "Stop run" : "Back to activity";
    showReview(run, customerOnly, (body) => post("action", body));
    return;
  }
  showOperator(snapshot, active);
}

function configureRun(showSetup) {
  setup = showSetup;
  by("problem").textContent = "";
  render();
  document.querySelector("#operator section:not([hidden]) h1").focus();
  window.scrollTo(0, 0);
}

function stop() {
  control("stop", { runId: snapshot.run.id });
}

start.onchange = updateCustomerLink;
start.onsubmit = (event) => {
  event.preventDefault();
  control("run", { ...Object.fromEntries(new FormData(start)), observer });
};
by("rerun").onclick = () => {
  const { scenario, mode } = snapshot.run;
  control("run", { scenario, mode, observer });
};
by("stop").onclick = stop;
by("new").onclick = () => configureRun(true);
by("previous").onclick = () => configureRun(false);
by("inspect").onclick = () => {
  inspecting = true;
  render();
};
by("back").onclick = () => {
  if (snapshot.run.mode === "auto" && activeRun(snapshot.run)) return stop();
  inspecting = false;
  render();
};

const endpoint = new URL("/api/events", location.origin);
if (customerOnly) {
  endpoint.searchParams.set("view", "customer");
  if (query.has("check"))
    endpoint.searchParams.set("check", query.get("check"));
} else endpoint.searchParams.set("observer", observer);
const stream = new EventSource(endpoint);
stream.onmessage = (event) => {
  const data = JSON.parse(event.data);
  if (!snapshot || snapshot.run?.id !== data.run?.id) {
    const mode = query.get("mode");
    const preset =
      !snapshot &&
      !activeRun(data.run) &&
      (mode === "auto" || mode === "interactive")
        ? mode
        : undefined;
    setup = !data.run || !!preset;
    inspecting = false;
    if (startingInteractive && data.run?.mode === "interactive") {
      sessionStorage.verificationVisit = data.run.id;
      startingInteractive = false;
    }
    if (!customerOnly) configure(data, preset);
    window.scrollTo(0, 0);
  }
  // Follow each new check once in the tab that started the visit.
  // Back to activity stays put while that same check changes steps.
  if (
    !customerOnly &&
    data.run?.review &&
    sessionStorage.verificationVisit === data.run.id &&
    data.run.review.challengeId !== snapshot?.run?.review?.challengeId
  )
    inspecting = true;
  snapshot = data;
  by("connection").hidden = true;
  render();
};
by("reconnect").onclick = () => location.reload();
stream.onerror = () => {
  const closed = stream.readyState === EventSource.CLOSED;
  by("notice").textContent = closed
    ? "The local demo is unavailable."
    : "Connection interrupted. Reconnecting to the local demo…";
  by("reconnect").hidden = !closed;
  by("connection").hidden = false;
};

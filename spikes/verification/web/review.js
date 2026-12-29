/** @file Presents the current PAP check without showing the operator’s transcript. */
const by = (id) => document.getElementById(id);
const form = by("reply");
const answer = by("answer");
const submit = by("submit");
const deny = by("deny");
const widget = by("widget");
const retry = by("retry");
const checking = by("checking");
const problem = by("review-error");
const results = {
  approved: "Explanation accepted",
  denied: "Request denied",
  unresolved: "Request blocked",
  expired: "Verification expired",
};
let current;
let script;
let draft;

export function timeLeft(deadline) {
  const seconds = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
  return (
    Math.floor(seconds / 60) +
    ":" +
    String(seconds % 60).padStart(2, "0") +
    " left"
  );
}

function loadTurnstile() {
  if (window.turnstile) return Promise.resolve();
  script ??= new Promise((resolve, reject) => {
    const tag = document.createElement("script");
    tag.src =
      "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    tag.onload = resolve;
    tag.onerror = () => {
      script = undefined;
      tag.remove();
      reject();
    };
    document.head.append(tag);
  });
  return script;
}

function removeWidget() {
  if (current?.widgetId != null) {
    window.turnstile.remove(current.widgetId);
    current.widgetId = undefined;
  }
  widget.replaceChildren();
  widget.hidden = true;
}

export function closeReview(pending) {
  by("customer").hidden = true;
  if (!pending) draft = undefined;
  if (!current) return;
  if (pending && !form.hidden && !current.sending)
    draft = { key: current.key, text: answer.value };
  clearTimeout(current.expiry);
  clearTimeout(current.delay);
  clearInterval(current.timer);
  by("time-left").textContent = "";
  removeWidget();
  current = undefined;
  form.reset();
  answer.setCustomValidity("");
  form.hidden = true;
  retry.hidden = true;
  by("pending").hidden = true;
  by("request").textContent = "";
  by("context").textContent = "";
  by("help").open = false;
  checking.textContent = "";
  problem.textContent = "";
}

function heading(title, text) {
  by("question").textContent = title;
  by("description").textContent = text;
  document.title = title + " · Juniper Lane Salon";
  by("question").focus({ preventScroll: true });
  window.scrollTo(0, 0);
}

function widgetError(check, message) {
  if (check !== current) return;
  removeWidget();
  checking.textContent = "";
  problem.textContent = message;
  retry.hidden = false;
}

async function browser(check) {
  const unavailable =
    "The browser check couldn’t load. Allow challenges.cloudflare.com and try again.";
  const expired = "This response expired. Retry the browser check.";
  retry.hidden = true;
  problem.textContent = "";
  checking.textContent = "Loading the browser check…";
  widget.hidden = false;
  try {
    await loadTurnstile();
    if (check !== current) return;
    checking.textContent = "";
    check.widgetId = window.turnstile.render(widget, {
      ...check.review.widget,
      theme: "light",
      size: widget.clientWidth < 300 ? "compact" : "flexible",
      retry: "never",
      callback: (token) => send(check, "browser", token),
      "expired-callback": () => widgetError(check, expired),
      "timeout-callback": () => widgetError(check, expired),
      "error-callback": () => {
        widgetError(check, unavailable);
        return true;
      },
    });
  } catch {
    widgetError(check, unavailable);
  }
}

function setBusy(busy) {
  submit.disabled = busy;
  deny.disabled = busy;
  answer.readOnly = busy;
}

async function send(check, action, value) {
  if (check !== current || check.sending) return;
  check.sending = true;
  setBusy(true);
  problem.textContent = "";
  checking.textContent =
    action === "deny" ? "Stopping this request…" : "Checking your response…";
  const error = await check.post({
    runId: check.runId,
    challengeId: check.review.challengeId,
    action,
    answer: value,
  });
  if (!error || check !== current) return;
  check.sending = false;
  checking.textContent = "";
  if (action === "browser") return widgetError(check, error);
  problem.textContent = error;
  setBusy(false);
}

retry.onclick = () => browser(current);
deny.onclick = () => send(current, "deny");
answer.oninput = () => answer.setCustomValidity("");
form.onsubmit = (event) => {
  event.preventDefault();
  if (!answer.value.trim()) {
    answer.setCustomValidity("Enter an answer to continue.");
    answer.reportValidity();
    return;
  }
  send(current, submit.value, answer.value.trim());
};

function demonstrate(check) {
  const { action, answer: text } = check.review.autoAnswer;
  const button = action === "deny" ? deny : submit;
  setBusy(true);
  check.delay = setTimeout(() => {
    answer.value = text ?? "";
    check.delay = setTimeout(() => {
      button.disabled = false;
      button.click();
    }, 1650);
  }, 450);
}

function task(check) {
  const { step, request, prompt, context } = check.review;
  const clarifyIntent = step === "clarifyIntent";
  const intent = step === "intent" || clarifyIntent;
  const decision = step === "decision";
  if (intent) {
    heading(
      clarifyIntent ? "Describe your original request" : prompt,
      "Use fictional details only. Your assistant can see this conversation. Jev reviews your answers.",
    );
  } else {
    heading(
      decision ? "Review the request" : "Explain the change",
      decision
        ? "Deny the request or explain why you want your assistant to proceed."
        : "We need more information before your assistant can continue.",
    );
    by("pending").hidden = !request;
    by("request").textContent = request ?? "";
    by("context").textContent = context ?? "";
  }
  form.hidden = false;
  by("prompt").textContent = step === "intent" ? "Your answer" : prompt;
  deny.hidden = !decision && !clarifyIntent;
  submit.value = decision ? "approve" : step;
  submit.textContent = decision
    ? "Approve with justification"
    : intent
      ? "Continue"
      : "Submit explanation";
  setBusy(false);
  if (check.auto && check.review.autoAnswer) demonstrate(check);
}

function waitForCheck(run) {
  if (run?.mode === "auto") {
    heading(
      "Automatic demo",
      "The operator view handles customer checks for this run.",
    );
  } else if (run && ["complete", "error", "stopped"].includes(run.status)) {
    heading("Review ended", "There are no pending checks for this visit.");
  } else {
    heading(
      "No request to review",
      "If your assistant needs verification, the check will appear here.",
    );
  }
}

export function showReview(run, customerOnly, post) {
  const auto = run?.mode === "auto";
  const review = customerOnly && auto ? undefined : run?.review;
  const key = [run?.id, review?.challengeId, review?.step, run?.status].join(
    "/",
  );
  if (key === current?.key) return;
  if (
    !review &&
    current?.review?.step === "result" &&
    current.runId === run?.id
  )
    return;
  const saved = draft?.key === key ? draft.text : "";
  closeReview();
  const check = { key, review, runId: run?.id, auto, post };
  current = check;
  by("customer").hidden = false;
  by("review-mode").hidden = false;
  by("review-label").textContent =
    auto && review
      ? "Automatic demo · Scripted replies"
      : "Local demo · Customer view";
  by("reference").textContent = review
    ? "Request ID " + review.challengeId.slice(0, 8)
    : "";
  by("help").hidden = !review || review.step === "result";
  if (!review) return waitForCheck(run);
  if (review.step === "result")
    return heading(results[review.result], review.prompt);
  if (run.status === "running")
    return heading(
      "Checking your response…",
      "This page will update when the review is ready.",
    );
  if (!auto) {
    const countdown = () => {
      by("time-left").textContent = timeLeft(review.expiresAt);
    };
    countdown();
    check.timer = setInterval(countdown, 1000);
  }
  check.expiry = setTimeout(
    () => {
      closeReview();
      by("customer").hidden = false;
      by("help").hidden = true;
      heading(
        results.expired,
        "This check has ended. Your assistant needs a new check to continue.",
      );
    },
    Math.max(0, review.expiresAt - Date.now()),
  );
  if (review.step === "browser") {
    heading("Verify you’re human", review.prompt);
    browser(check);
  } else {
    answer.value = saved;
    task(check);
  }
}

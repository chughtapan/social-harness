/** @file Presents the current PAP check without showing the operator’s transcript. */
const by = (id) => document.getElementById(id);
const form = by("reply");
const answer = by("answer");
const submit = by("submit");
const deny = by("deny");
const explain = by("explain");
const writing = by("writing");
const widget = by("widget");
const retry = by("retry");
const checking = by("checking");
const problem = by("review-error");
const results = {
  approved: "Request approved",
  sent: "Request sent",
  notSent: "Request not sent",
  unconfirmed: "Delivery unconfirmed",
  denied: "Request stopped",
  unresolved: "Request not sent",
  expired: "This check has expired",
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
    const timeout = setTimeout(() => tag.onerror(), 15000);
    tag.onload = () => {
      clearTimeout(timeout);
      resolve();
    };
    tag.onerror = () => {
      clearTimeout(timeout);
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
    draft = { key: current.key, text: answer.value, writing: !writing.hidden };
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
  by("original").textContent = "";
  by("earlier").textContent = "";
  by("disagreement").textContent = "";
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
  explain.disabled = busy;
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
  if (writing.hidden) return;
  if (!answer.value.trim()) {
    answer.setCustomValidity(
      current.review.step === "decision" || current.review.step === "clarify"
        ? "Give a reason or choose Stop request."
        : "Describe what you asked for or choose Stop request.",
    );
    answer.reportValidity();
    return;
  }
  send(current, submit.value, answer.value.trim());
};

function allowChange() {
  const title = "Allow this " + current.review.requestLabel + "?";
  by("question").textContent = title;
  document.title = title + " · Juniper Lane Salon";
  by("description").textContent =
    "If the check passes, your assistant can send this exact message once. Only the salon can confirm an appointment.";
  explain.hidden = true;
  writing.hidden = false;
  submit.hidden = false;
  answer.disabled = false;
}

explain.onclick = () => {
  allowChange();
  answer.focus();
};

function demonstrate(check) {
  const { action, answer: text } = check.review.autoAnswer;
  const button = action === "deny" ? deny : submit;
  setBusy(true);
  check.delay = setTimeout(() => {
    if (action === "approve") allowChange();
    answer.value = text ?? "";
    check.delay = setTimeout(() => {
      button.disabled = false;
      button.click();
    }, 1650);
  }, 450);
}

function task(check, saved) {
  const {
    step,
    request,
    prompt,
    original,
    description,
    earlier,
    disagreement,
  } = check.review;
  const clarifyIntent = step === "clarifyIntent";
  const intent = step === "intent" || clarifyIntent;
  const decision = step === "decision";
  if (intent) {
    heading(
      prompt,
      clarifyIntent
        ? "Include what you wanted your assistant to do and which salon service it was about."
        : "We’ll compare your instructions with the request on hold. Include the service and what you asked for.",
    );
  } else {
    heading(
      decision
        ? "Should your assistant send this request?"
        : "Why send this message?",
      decision
        ? "To change the message, stop the request and tell your assistant. To send it as written, give a reason first."
        : "We couldn’t confirm a reason to send this exact message. You can clarify or stop the request.",
    );
    by("pending").hidden = false;
    by("original").textContent = description;
    by("request").textContent = request;
    by("earlier").textContent = earlier ?? "";
    by("different").hidden = !disagreement;
    by("disagreement").textContent = disagreement ?? "";
  }
  form.hidden = false;
  by("prompt").textContent = intent
    ? "Your instructions"
    : decision
      ? prompt
      : "Your reason";
  answer.value = saved?.text ?? original ?? "";
  explain.hidden = !decision;
  writing.hidden = decision;
  submit.hidden = decision;
  answer.disabled = decision;
  submit.value = decision ? "approve" : step;
  submit.textContent = intent
    ? "Review request"
    : "Allow " + check.review.requestLabel;
  if (decision && saved?.writing) allowChange();
  setBusy(false);
  if (check.auto && check.review.autoAnswer) demonstrate(check);
}

function waitForCheck(run) {
  if (run && ["complete", "error", "stopped"].includes(run.status)) {
    heading(
      "This review has ended",
      "You can close this page and return to your assistant.",
    );
  } else {
    heading(
      "No request to review",
      "If your assistant needs your permission, the request will appear here.",
    );
  }
}

export function showingReceipt(run) {
  return current?.review?.step === "result" && current.runId === run?.id;
}

export function showReview(run, customerOnly, post) {
  const auto = run?.mode === "auto";
  const review = customerOnly && auto ? undefined : run?.review;
  const key = [
    run?.id,
    review?.challengeId,
    review?.step,
    review?.result,
    run?.status,
  ].join("/");
  if (key === current?.key) return;
  if (!review && showingReceipt(run)) return;
  const saved = draft?.key === key ? draft : undefined;
  closeReview();
  const check = { key, review, runId: run?.id, auto, post };
  current = check;
  by("customer").hidden = false;
  by("review-mode").hidden = customerOnly;
  by("review-label").textContent = auto
    ? "Automatic playback"
    : "Customer view";
  by("why").textContent = review?.why ?? "";
  by("reference").textContent = review
    ? "Ref. " + review.challengeId.slice(0, 8)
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
    heading("Security check", review.prompt);
    browser(check);
  } else {
    task(check, saved);
  }
}

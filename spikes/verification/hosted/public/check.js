/** @file Renders Turnstile and reports the server's decision on its response. */
const panel = document.querySelector("#widget");
const message = document.querySelector("#status");
const retry = document.querySelector("button");
const unavailable =
  "The browser check is unavailable. Please try again in a moment.";
const expired = "The check expired. Try again to start a new check.";
retry.onclick = () => location.reload();

function failure(reason) {
  panel.hidden = true;
  message.textContent = reason;
  message.className = "error";
  retry.hidden = false;
}

async function submit(token) {
  panel.hidden = true;
  message.textContent = "Checking your response…";
  try {
    const response = await fetch("/check", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: token,
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 403)
      return failure("We couldn’t verify this response. Please try again.");
    if (!response.ok || (await response.json()).passed !== true)
      return failure(unavailable);
    document.title = "Browser check complete · Juniper Lane Salon";
    document.querySelector("h1").textContent = "Browser check complete";
    document.querySelector("#instructions").textContent =
      "You can close this tab.";
    message.textContent = "";
  } catch {
    failure(unavailable);
  }
}

async function start() {
  message.textContent = "Loading the browser check…";
  const response = await fetch("/check", {
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) return failure(unavailable);
  const settings = await response.json();
  const script = document.createElement("script");
  script.src =
    "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
  const timer = setTimeout(() => failure(unavailable), 15_000);
  script.onerror = () => {
    clearTimeout(timer);
    failure(unavailable);
  };
  script.onload = () => {
    clearTimeout(timer);
    if (panel.hidden) return;
    if (!window.turnstile) return failure(unavailable);
    message.textContent = "";
    window.turnstile.render(panel, {
      ...settings,
      theme: "light",
      size: panel.clientWidth < 300 ? "compact" : "flexible",
      retry: "never",
      callback: submit,
      "error-callback": () => failure(unavailable),
      "expired-callback": () => failure(expired),
      "timeout-callback": () => failure(expired),
    });
  };
  document.head.append(script);
}

start().catch(() => failure(unavailable));

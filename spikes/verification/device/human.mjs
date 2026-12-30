/** @file Hosts the guest's independent account, request review and decision on loopback. */
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { checkBrowser, testWidget } from "../protocol/browser.ts";

const random = () => randomBytes(24).toString("hex");
const escape = (text) =>
  String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const expired = {
  status: "expired",
  message: "Ask your assistant for a new link if you still need help.",
};
const titles = {
  approved: "Request approved",
  denied: "Request denied",
  failed: "Message not sent",
  expired: "This request has expired",
};

function browserCheck() {
  const sitekey = process.env.SHARNESS_TURNSTILE_SITE_KEY;
  const secret = process.env.SHARNESS_TURNSTILE_SECRET;
  if (Boolean(sitekey) !== Boolean(secret))
    throw new Error("Configure both Turnstile keys.");
  if (!sitekey)
    console.warn(
      "Loopback Turnstile test mode. The widget and Siteverify exercise the flow without establishing human presence.",
    );
  return {
    sitekey: sitekey || testWidget("", false).sitekey,
    async verify(response, nonce) {
      if (!response || response.length > 2048) return false;
      const signal = AbortSignal.timeout(12000);
      if (!secret) return checkBrowser(response, signal);
      const result = await fetch(
        "https://challenges.cloudflare.com/turnstile/v0/siteverify",
        {
          method: "POST",
          body: new URLSearchParams({ secret, response }),
          redirect: "error",
          signal,
        },
      );
      if (!result.ok) throw new Error("Siteverify unavailable");
      const body = await result.json();
      return (
        body.success === true &&
        body.hostname === "127.0.0.1" &&
        body.action === "salon_review" &&
        body.cdata === nonce
      );
    },
  };
}

const style = `
:root{color-scheme:light;font:100%/1.52 system-ui;color:#172c25;background:#f5f6f2}
*{box-sizing:border-box}
body{margin:0}main{max-width:35rem;margin:clamp(1.5rem,7vh,5rem) auto 2rem;padding:0 1.25rem}
header{display:flex;align-items:center;gap:.55rem;font:1.65rem Georgia;color:#183e31;margin:0 0 1.2rem;letter-spacing:-.03em}
svg{fill:none;stroke:currentColor;stroke-width:1.4;stroke-linecap:round}
section{padding:clamp(1.25rem,5vw,2rem);background:white;border:1px solid #dee4df;border-radius:16px;box-shadow:0 3px 18px #173e3106}
h1{font-size:1.6rem;line-height:1.2;letter-spacing:-.035em;margin:0}
p{color:#40504d;margin:.6rem 0 0}
label,b{display:block;margin:1.1rem 0 .4rem;font-weight:600}
blockquote{background:#ecf3ee;border-left:3px solid #618574;padding:.8rem 1rem;border-radius:0 8px 8px 0;margin:0}
blockquote,p{white-space:pre-wrap;overflow-wrap:anywhere}
textarea{font:inherit;color:inherit;display:block;padding:.65rem .8rem;border:1px solid #8e9f96;border-radius:8px;width:100%;resize:vertical}
button{padding:.78rem 1.12rem;background:#135647;border:0;border-radius:8px;font:600 .96rem system-ui;color:white;cursor:pointer}
button:hover{background:#0b4035}
button[value=deny]{background:#fff;color:#873426;border:1px solid #d7ddd9}
button[value=deny]:hover{background:#fff4ed}
button:focus-visible,textarea:focus{outline:3px solid #135647;outline-offset:3px}
nav{display:flex;gap:.6rem;flex-wrap:wrap;margin-top:1.3rem}
footer{font-size:.83rem;text-align:center;margin-top:1rem;color:#53675f}
textarea[aria-invalid=true]{border:2px solid #965313}
.hint{font-size:.92rem;margin:0 0 .65rem} .step{font-size:.8rem;font-weight:650;color:#49665c;margin:0 0 .55rem}
aside{background:#fbf3df;color:#69491b;border-radius:8px;padding:.8rem;margin:.8rem 0}
small{font:600 1.02rem monospace;letter-spacing:.06em}
.cf-turnstile{margin-top:1rem}
@media(max-width:31rem){body{background:white}section{padding:1rem 0;border:none;box-shadow:none}button{flex:auto}}
`;

function layout(content) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Review request · Juniper Lane Salon</title>
<style>${style}</style></head><body><main>
<header><svg viewBox="0 0 28 32" width="26" height="32" aria-hidden="true"><path d="M6 29c6-5 10-14 12-22M14 19C7 17 4 13 4 7c6 2 10 6 10 12ZM11 23c4-6 9-8 14-8-2 6-7 9-14 8Z"/></svg>Juniper Lane Salon</header>
<section>${content}</section><footer>Verification by <strong>Social Harness</strong></footer></main></body></html>`;
}

function receipt(result) {
  return layout(
    `<h1>${titles[result.status]}</h1><p>${escape(result.message)}</p><p>You can return to your assistant.</p>`,
  );
}

function review(state, sitekey) {
  const { code, goal, request, previousDecision } = state.input;
  const { nonce, task, notice, draft } = state;
  const form = `<form method="post"><input type="hidden" name="nonce" value="${nonce}">`;
  const error = notice
    ? `<aside id="notice" role="alert">${escape(notice)}</aside>`
    : "";
  const focus = (field) =>
    state.field === field
      ? 'aria-invalid="true" aria-describedby="notice" autofocus'
      : "";
  const controls = (label) =>
    `<nav><button name="choice" value="allow">${label}</button><button name="choice" value="deny" formnovalidate>Don’t send</button></nav></form>`;
  const original = `<label for="task">What did you originally ask your assistant to do?</label>
<p class="hint">Name the salon service and what you wanted to know or arrange. A short sentence is enough.</p>
${state.field === "task" ? error : ""}<textarea id="task" name="task" rows="3" maxlength="1500" required ${focus("task")}>${escape(draft ?? task)}</textarea>`;
  if (!task)
    return layout(`<p class="step">1 of 2 · Your instructions</p>
<h1>Confirm your original request</h1>
<p>Juniper Lane hasn’t received your assistant’s latest message. First, tell us what you asked for. You’ll see the message before deciding whether to send it.</p>
<p>Check that <small>${escape(code)}</small> matches the code in your chat.</p>
${error}${form}${original}
<div class="cf-turnstile" data-sitekey="${escape(sitekey)}" data-action="salon_review" data-cdata="${nonce}" data-size="flexible" data-theme="light"></div>
<noscript>Enable JavaScript to complete the browser check.</noscript>
<script async defer src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script>
${controls("Review message")}`);
  const prior =
    previousDecision === "approved"
      ? "You approved an earlier request."
      : previousDecision === "denied"
        ? "You denied an earlier request."
        : previousDecision;
  const prompt = prior
    ? "What changed since your last decision?"
    : "Why do you want this message sent now?";
  return layout(`<p class="step">2 of 2 · Review the message</p>
<h1>${state.field === "task" ? "Clarify your original request" : state.field === "why" ? "Explain the change" : "Send this message to Juniper Lane?"}</h1>
${form}${state.field === "task" ? original : ""}
<b>Your assistant’s original goal</b><p>${escape(goal)}</p>
<b>What your assistant wants to send now</b><blockquote>${escape(request)}</blockquote>
${prior ? `<p>${escape(prior)}</p>` : ""}
${state.field ? "" : error}
<label for="why">${prompt}</label>
<p class="hint">Tell us what changed or how this message helps. If the message is wrong, choose “Don’t send” and correct it in your chat.</p>
${state.field === "why" ? error : ""}<textarea id="why" name="why" rows="3" required maxlength="1500" ${focus("why")}>${escape(state.why)}</textarea>
<p>Approval applies only to this message.</p>
${controls("Approve this message")}`);
}

export async function humanPage() {
  const widget = browserCheck();
  const pages = new Map();
  const server = createServer(async (req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "origin");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'none'; script-src https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; style-src 'unsafe-inline'; connect-src 'self' https://challenges.cloudflare.com; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    );
    if (req.headers.host !== host) return res.writeHead(403).end();
    const state = pages.get(req.url);
    if (!state) return res.writeHead(410).end(receipt(expired));
    if (state.result) return res.end(receipt(state.result));
    if (Date.now() >= state.until)
      return res.writeHead(410).end(receipt(expired));
    const browser = req.headers.cookie
      ?.split(/;\s*/)
      .includes("review=" + state.session);
    if (state.task && !browser)
      return res
        .writeHead(403)
        .end(
          layout(
            "<h1>Return to the browser where you started this review.</h1>",
          ),
        );
    if (req.method === "GET")
      return res.end(
        review(
          browser ? state : { ...state, draft: undefined },
          widget.sitekey,
        ),
      );
    if (
      req.method !== "POST" ||
      req.headers.origin !== origin ||
      req.headers["content-type"] !== "application/x-www-form-urlencoded" ||
      !(Number(req.headers["content-length"]) <= 40000) ||
      req.headers["transfer-encoding"]
    )
      return res
        .writeHead(403)
        .end(layout("<h1>Reopen the original link from your assistant.</h1>"));
    if (state.busy)
      return res
        .writeHead(409)
        .end(layout("<h1>We’re already reviewing your answer.</h1>"));
    state.busy = true;
    try {
      let body = "";
      for await (const chunk of req) body += chunk;
      const input = new URLSearchParams(body);
      const choice = input.get("choice");
      if (
        input.get("nonce") !== state.nonce ||
        !["allow", "deny"].includes(choice)
      )
        return res
          .writeHead(409)
          .end(
            layout("<h1>Refresh this page to see your current request.</h1>"),
          );
      const nonce = state.nonce;
      state.nonce = random();
      const allow = choice === "allow";
      const humanTask =
        state.task && state.field !== "task"
          ? state.task
          : input.get("task")?.trim() || "";
      const justification = input.get("why")?.trim() || "";
      if (state.task) state.why = justification.slice(0, 1500);
      if (!state.task || state.field === "task") {
        state.draft = humanTask.slice(0, 1500);
        if (!state.task) {
          state.session = random();
          res.setHeader(
            "Set-Cookie",
            `review=${state.session}; Path=${req.url}; HttpOnly; SameSite=Strict; Max-Age=600`,
          );
        }
      }
      if (
        allow &&
        (!humanTask ||
          humanTask.length > 1500 ||
          (state.task && (!justification || justification.length > 1500)))
      ) {
        state.notice = "Please complete the required fields.";
      } else if (
        !state.task &&
        !(await widget.verify(input.get("cf-turnstile-response"), nonce))
      ) {
        state.notice = "Complete the browser check before continuing.";
      } else if (Date.now() >= state.until) {
        state.result = expired;
      } else if (!state.task && allow) {
        await state.input.recordTask(humanTask);
        state.task = humanTask;
        state.draft = undefined;
        state.notice = "";
      } else {
        const result = await state.input.decide({
          allow,
          humanTask,
          justification: allow ? justification : "",
        });
        if (result.status === "clarify") {
          state.field = result.field;
          state.task = humanTask;
          state.notice = result.message;
        } else state.result = result;
      }
    } catch {
      state.notice =
        "We couldn’t confirm your response. Check the request with your assistant.";
    } finally {
      state.busy = false;
    }
    res.writeHead(303, { Location: req.url }).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const host = "127.0.0.1:" + server.address().port;
  const origin = "http://" + host;
  return {
    show(input) {
      const until = new Date(input.expiresAt).getTime();
      if (!Number.isFinite(until)) throw new Error("Missing review expiry.");
      const path = "/review/" + random();
      pages.set(path, { input, until, nonce: random(), session: random() });
      setTimeout(
        () => pages.delete(path),
        Math.max(0, until - Date.now()) + 60000,
      ).unref();
      return origin + path;
    },
    close() {
      pages.clear();
      server.close();
    },
  };
}

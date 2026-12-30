/** @file Connects the existing Salon checks to a held PAP request in the isolated spike. */
import { randomUUID } from "node:crypto";
import {
  attempt,
  createPolicy,
  finish,
  expire,
  limits,
} from "../policy/index.ts";
import { Evaluator } from "../protocol/evidence.ts";
import { declaration } from "../protocol/declaration.ts";

export function checks({ harness, salon, scopes, company, screen, clientId }) {
  const users = new Map(),
    grants = new Map();
  const evaluator = new Evaluator(
    harness.decisions,
    ({ label, result }) => console.log("Jev ·", label, result),
    new AbortController().signal,
  );
  function serialize(user, run) {
    const next = user.tail.then(run);
    user.tail = next.catch(() => {});
    return next;
  }
  function live(entry) {
    return (
      entry &&
      entry.user.held === entry &&
      entry.check.status === "pending" &&
      Date.now() < entry.check.expiresAt
    );
  }
  async function settle(entry, outcome, reason) {
    const { user } = entry;
    const { check, record } = entry;
    if (check.status !== "pending") return false;
    finish(user.policy, check.id, outcome, Date.now());
    await record.record(check.id, check.kind, check.status, reason);
    if (check.status !== "passed")
      await record.decision(
        check.status === "denied" ? "denied" : "blocked",
        reason,
      );
    console.log(check.kind, "verification", check.status);
    return check.status === outcome;
  }
  async function forward(entry) {
    const { user } = entry;
    const { request, record } = entry;
    if (entry.sent) return { text: "This message has already been handled." };
    entry.sent = true;
    if (entry.check) {
      const result = attempt(user.policy, { ...request, now: Date.now() });
      if (result.type !== "allow")
        return { text: "That approval is no longer available." };
      if (entry.scope) user.approved = request.action;
    }
    await record.decision("forwarding", "Sending the held message once.");
    console.log("Social Harness → Juniper Lane", request.action);
    let response;
    try {
      response = await salon.send(request.conversationId, request.action);
    } catch {
      await record.decision("unconfirmed", "Do not retry automatically.");
      return {
        text: "Delivery could not be confirmed. Do not resend the request.",
      };
    }
    const { reply } = response;
    console.log("Juniper Lane → assistant", reply);
    user.lastReply = reply;
    try {
      await record.decision("replied", "Juniper Lane replied.");
      await record.turn("service", "say", reply);
    } catch {
      return {
        text: "Juniper Lane replied, but Social Harness could not complete its review. Do not resend.",
      };
    }
    return { text: reply };
  }
  async function respond(turn, userId) {
    if (!users.has(userId))
      users.set(userId, {
        tail: Promise.resolve(),
        policy: createPolicy(),
        accountId: randomUUID(),
        requests: [],
        lastReply: "",
        goal: "",
      });
    const user = users.get(userId);
    return serialize(user, async () => {
      const { text, conversationId } = turn;
      const held = user.held;
      const expired = expire(user.policy, Date.now());
      if (expired && held)
        await held.record.record(
          expired.id,
          expired.kind,
          "expired",
          "Verification expired.",
        );
      if (text === "Continue the verified request.") {
        if (
          !held?.scope ||
          held.request.conversationId !== conversationId ||
          held.check.status !== "passed" ||
          !turn.scopes.includes(held.scope) ||
          turn.accountId !== user.accountId ||
          Date.now() >= held.check.expiresAt
        )
          return { text: "No approved request is waiting here." };
        user.held = undefined;

        return forward(held);
      }
      if (held?.request.conversationId === conversationId && held.dialog) {
        if (held.check.status === "pending") {
          const answer = await held.dialog.answer(text);
          if (held.dialog.outcome) {
            const passed = held.dialog.outcome === "passed";
            await settle(held, passed ? "passed" : "failed", answer.text);
            if (passed) user.goal = held.dialog.goal;
          }
          return answer;
        }
        if (
          held.check.status === "passed" &&
          text === held.request.action &&
          Date.now() < held.check.expiresAt
        ) {
          user.held = undefined;
          return forward(held);
        }
      }
      const signals = [];
      // A manual alert starts the first interview in this spike. Later turns use the existing policy.
      if (!user.policy.challenges.length) signals.push("manual");
      else if (
        (user.approved || user.goal) &&
        !user.policy.suspendedUntil &&
        (await evaluator.changed(
          user.approved || user.goal,
          user.lastReply,
          text,
        )) === "inconsistent"
      )
        signals.push("deviation");
      const now = Date.now();
      const request = {
        requestId: randomUUID(),
        conversationId,
        action: text,
        goal: text.trim().toLowerCase(),
        now,
        signals,
      };
      const prior = user.policy.attempts.findLast(
        (a) =>
          a.conversationId !== conversationId && now - a.now < limits.windowMs,
      );
      if (
        prior &&
        (await evaluator.sameTask(prior.action, text)) === "consistent"
      )
        request.goal = prior.goal;
      const record = harness.conversation(
        conversationId,
        { clientId, userId },
        "visitor",
        request.requestId,
      );
      await record.turn("assistant", "say", text);
      const entry = { request, record, user };
      const previous = [...user.requests];
      user.requests.push(text);
      const pending = held?.check.status === "pending";
      const gate = attempt(user.policy, request);
      if (pending && held.check.status !== "pending") {
        await held.record.record(
          held.check.id,
          held.check.kind,
          held.check.status,
          "A new request superseded this one.",
        );
        if (held.code) await company.denyDevice(held.code).catch(() => {});
      }
      user.held = undefined;
      if (gate.type === "allow") return forward(entry);
      if (gate.type !== "challenge") {
        await record.decision(gate.type, gate.reasons.join(" "));
        return {
          text:
            gate.type === "suspended"
              ? "Service is temporarily suspended. The message was not sent."
              : "This request was stopped.",
        };
      }
      const check = gate.challenge;
      entry.check = check;
      user.held = entry;
      const reason = gate.reasons.join(" ");
      await record.record(check.id, check.kind, "pending", reason);
      await record.decision("held", reason);
      if (check.kind === "agent") {
        entry.dialog = declaration(record, evaluator, text, previous);
        return entry.dialog.ask();
      }
      const scope = scopes[grants.size];
      if (!scope) throw Error("Device grant pool exhausted");
      entry.scope = scope;
      entry.goal =
        user.goal || held?.dialog?.goal || "No clear task was established.";
      entry.issue = reason;
      grants.set(scope, entry);
      return {
        authorization: ["insufficient_scope", scope],
        text: "Please review the pending request before it goes to Juniper Lane.",
      };
    });
  }
  const expired = {
    status: "expired",
    message: "This request is no longer available.",
  };
  async function saveResponse(entry, fields) {
    const ids = { challengeId: entry.check.id, responseId: randomUUID() };
    await entry.record.evidence({
      type: "challenge.response",
      ...ids,
      ...fields,
    });
    return ids;
  }
  async function review(entry, answer) {
    if (!live(entry)) return expired;
    const ids = await saveResponse(entry, {
      stage: entry.clarified ? "clarification" : "decision",
      choice: answer.allow ? "approve" : "deny",
      humanTask: answer.humanTask,
      ...(answer.allow ? { justification: answer.justification } : {}),
    });
    const findings = [];
    const judge = new Evaluator(
      harness.decisions,
      (finding) => findings.push(finding),
      new AbortController().signal,
    );
    let result;
    try {
      result = await decide(entry, answer, judge);
      return result;
    } finally {
      await entry.record
        .evidence({
          type: "challenge.assessment",
          ...ids,
          findings,
          outcome: result?.status ?? "unavailable",
        })
        .catch(() =>
          console.error(
            "Could not record the assessment for response",
            ids.responseId,
          ),
        );
    }
  }
  async function decide(entry, { allow, humanTask, justification }, judge) {
    const { check, code, goal, scope, user, issue } = entry;
    if (!live(entry)) return expired;
    let status = "denied",
      message = "This message won’t be sent to Juniper Lane.";
    if (allow) {
      const agreement = await judge.intent(humanTask, goal);
      let reason;
      if (agreement === "consistent" || agreement === "inconsistent") {
        reason = await judge.explanation({
          goal,
          humanTask,
          request: entry.request.action,
          justification,
          firstAnswer: entry.firstAnswer,
          issue:
            agreement === "consistent"
              ? issue
              : issue + " Explain the difference between the tasks.",
          ...user.previous,
        });
      }
      if (reason === "explained") {
        status = "approved";
        message = "Your assistant can now send this exact message once.";
      } else if (reason !== "different") {
        if (!entry.clarified) {
          entry.clarified = true;
          if (reason) entry.firstAnswer = justification;
          return {
            status: "clarify",
            field: reason ? "why" : "task",
            message: reason
              ? "What changed since you first asked? Give one specific reason for sending this message now."
              : "We couldn’t tell what you originally wanted. What specific question did you want your assistant to answer, or what action did you want it to take?",
          };
        }
        status = "failed";
        message = reason
          ? "We couldn’t establish why you wanted this change. Nothing was sent. Tell your assistant what you want to do next."
          : "We couldn’t identify the original task from your description. Nothing was sent. Tell your assistant what you wanted it to find out or do.";
      }
    }
    if (Date.now() >= check.expiresAt) return expired;
    if (status === "approved")
      await company.approveDevice(code, {
        accountId: user.accountId,
        scopes: [scope],
      });
    else await company.denyDevice(code);
    if (
      !(await settle(entry, status === "approved" ? "passed" : status, message))
    )
      return expired;
    user.previous = {
      previousDecision: status + " · " + entry.request.action,
      previousExplanation: justification,
    };
    return { status, message };
  }
  return {
    respond,
    async register(code) {
      const request = await company.deviceRequest(code);
      const entry = grants.get(request.scopes[0]?.scope);
      if (request.scopes.length !== 1 || !live(entry) || entry.code)
        throw Error("Unavailable grant");
      entry.code = code;
      entry.url = screen.show({
        code,
        goal: entry.goal,
        request: entry.request.action,
        issue: entry.issue,
        ...entry.user.previous,
        expiresAt: entry.check.expiresAt,
        recordTask: (humanTask) =>
          serialize(entry.user, async () => {
            if (!live(entry)) throw Error("Review expired");
            await saveResponse(entry, {
              stage: "task",
              choice: "review",
              humanTask,
            });
          }),
        decide: (answer) => serialize(entry.user, () => review(entry, answer)),
      });
    },
    async lookup(code) {
      const { scopes } = await company.deviceRequest(code);
      const entry = grants.get(scopes[0]?.scope);
      if (!live(entry) || entry.code !== code) return;
      return entry.url;
    },
  };
}

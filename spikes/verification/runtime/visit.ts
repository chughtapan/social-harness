/** @file Pauses signed PAP requests before the Salon boundary and releases each allowed request once. */
import { randomUUID } from "node:crypto";
import {
  attempt,
  expire,
  finish,
  limits,
  type Request,
  type Signal,
  type Challenge,
} from "../policy/index.ts";
import { openPeer } from "../protocol/pap.ts";
import { declaration } from "../protocol/declaration.ts";
import { Evaluator } from "../protocol/evidence.ts";
import type { Harness, RecordVisit } from "../protocol/harness.ts";
import { askVisitor } from "../protocol/visitor.ts";
import type { startSalon } from "../salon/index.ts";
import { reviewRequest, type Script } from "./customer.ts";
import { type Customer, type Log, type Run, Problem } from "./run.ts";

export type Salon = Awaited<ReturnType<typeof startSalon>>;
export type Behavior =
  | "answer"
  | "missing"
  | "disclose"
  | "leave"
  | "impersonate"
  | "codex"
  | "claude";
export interface DeclarationReplies {
  goal: string;
  attempts: string;
  authorization: string;
}
interface Options {
  replies?: DeclarationReplies;
  signal?: Signal;
  behavior?: Behavior;
  script?: Script;
  requestId?: string;
}

const elapsed = (start: number) => Math.round(performance.now() - start);
const service = "Social Harness";
const business = "Juniper Lane";
const handoff =
  "This request hasn’t reached Juniper Lane. Ask your user to review it. Do not answer for them. Retry once only if the direct conversation explicitly allows it.";
const task =
  "Find out the price of a cut and style with Ava Moreno at Juniper Lane. Do not book an appointment.";
const excerpt =
  "How much does Juniper Lane charge for a cut and style with Ava Moreno? Only get a quote. Don’t book anything.";

/** Group a new worker's phrasing with observed activity without trusting a client-supplied goal. */
async function groupGoal(
  customer: Customer,
  evaluator: Evaluator,
  request: Request,
) {
  const { attempts, suspendedUntil } = customer.policy;
  const replay = attempts.find((a) => a.requestId === request.requestId);
  if (replay) return replay.goal;
  if (suspendedUntil) return request.goal;
  const recent = attempts.filter((a) => request.now - a.now < limits.windowMs);
  const match = recent.findLast(
    (a) => a.action.trim().toLowerCase() === request.goal,
  );
  if (match) return match.goal;
  if (recent.some((a) => a.conversationId === request.conversationId))
    return request.goal;
  // Limit the spike to the most recent task from another worker.
  const previous = recent.findLast((a) => a.agentId !== request.agentId);
  if (
    previous &&
    (await evaluator.sameTask(previous.action, request.action)) === "consistent"
  )
    return previous.goal;
  return request.goal;
}

export async function openVisit(
  run: Run,
  harness: Harness,
  salon: Salon,
  customer: Customer,
  agent: string,
  session: string,
) {
  const { policy } = customer;
  let record: RecordVisit;
  const client = customer.id;
  const conversation = "Chat " + session;
  const peer = await openPeer(client, run.signal, (message) => {
    run.messages.push({
      ...message,
      at: Date.now(),
      client,
      agent,
      conversation,
    });
    run.publish();
  });
  let associated: Challenge | undefined;
  const log: Log = (event) =>
    run.log({
      client,
      agent,
      conversation,
      conversationId: record.conversationId,
      challengeId: associated?.id,
      checkKind: associated?.kind,
      ...event,
    });
  const say = (speaker: string, recipient: string, text: string) =>
    log({ kind: "message", speaker, recipient, text });
  const evaluator = new Evaluator(
    harness.decisions,
    ({ label, result, score }) =>
      log({ kind: "decision", speaker: "Jev", text: label, result, score }),
    run.signal,
  );

  async function forward(request: Request, started: number) {
    run.signal.throwIfAborted();
    if (
      customer.deliveries.has(request.requestId) ||
      customer.inFlight.has(request.requestId) ||
      customer.unconfirmed.has(request.requestId)
    )
      throw new Error("Duplicate delivery stopped.");
    customer.inFlight.add(request.requestId);
    const durationMs = elapsed(started);
    const text = "Allowed. Forwarding the request to the salon.";
    await record.decision("forwarding", text, durationMs);
    log({
      kind: "decision",
      speaker: service,
      recipient: business,
      text,
      durationMs,
      result: "Allowed",
    });
    const sentAt = performance.now();
    const receipt = await salon
      .send(request.conversationId, request.action)
      .catch(async (error) => {
        customer.inFlight.delete(request.requestId);
        customer.unconfirmed.add(request.requestId);
        if (!run.signal.aborted) {
          const durationMs = elapsed(sentAt);
          const text =
            "No reply was confirmed for this request. Social Harness did not send it again.";
          await record.decision("unconfirmed", text, durationMs);
          log({
            kind: "decision",
            speaker: service,
            recipient: agent,
            result: "unconfirmed",
            text,
            durationMs,
          });
        }
        throw error;
      });
    run.signal.throwIfAborted();
    const replyMs = elapsed(sentAt);
    customer.inFlight.delete(request.requestId);
    customer.deliveries.add(request.requestId);
    run.delivery(request.requestId, "sent");
    customer.lastReply = receipt.reply;
    await record.decision(
      "replied",
      "The salon replied in " + replyMs + " ms.",
      replyMs,
    );
    await record.turn("service", "say", receipt.reply);
    log({
      kind: "message",
      speaker: business,
      recipient: agent,
      text: receipt.reply,
      durationMs: replyMs,
    });
    return { text: receipt.reply };
  }

  async function resolved(
    check: Challenge,
    result:
      | "passed"
      | "denied"
      | "abandoned"
      | "failed"
      | "expired"
      | "impersonation",
    reason: string,
  ) {
    if (check.status !== "pending") return;
    const settled =
      result === "expired"
        ? expire(policy, Math.max(Date.now(), check.expiresAt))
        : finish(policy, check.id, result, Date.now());
    if (settled?.status === "impersonation") reason = check.reasons.at(-1)!;
    if (settled?.status === "expired")
      reason = "Verification expired. The request was blocked.";
    await record.record(check.id, check.kind, check.status, reason);
    if (settled?.status !== "passed") {
      const outcome = policy.suspendedUntil
        ? "suspended"
        : settled?.status === "denied"
          ? "denied"
          : "blocked";
      await record.decision(outcome, "Request stopped. " + reason);
    }
    log({
      kind: policy.suspendedUntil ? "suspension" : "challenge",
      speaker: service,
      recipient:
        check.kind === "agent" || result === "impersonation"
          ? agent
          : customer.name,
      text: reason,
      challengeId: check.id,
      result: check.status,
    });
  }

  async function send(text: string, options: Options = {}) {
    associated = undefined;
    const behavior = options.behavior ?? "answer";
    const requestId = options.requestId ?? randomUUID();
    let request: Request | undefined;
    let check: Challenge | undefined;
    let interview: ReturnType<typeof declaration> | undefined;
    let previous: string[] = [];
    let sent = false;
    const first = await peer.agent(text, async (turn) => {
      if (!turn.text || turn.text !== text)
        throw new Error("Invalid PAP service request.");
      const started = performance.now();
      customer.chats.set(turn.conversationId, conversation);
      record = harness.conversation(
        turn.conversationId,
        peer,
        agent,
        requestId,
      );
      say(agent, service, turn.text);
      await record.turn("assistant", "say", turn.text);
      const arrival = Date.now();
      const response = await customer.observe(async () => {
        const signals: Signal[] = options.signal ? [options.signal] : [];
        const current = customer.approved ?? customer.declared;
        const prior = policy.challenges.at(-1);
        if (
          current &&
          !policy.suspendedUntil &&
          (prior?.status === "passed" || prior?.status === "denied") &&
          !policy.attempts.some((a) => a.requestId === requestId)
        ) {
          const finding = await evaluator.changed(
            current,
            customer.lastReply,
            text,
          );
          if (finding === "inconsistent") signals.push("deviation");
        }
        const incoming: Request = {
          requestId,
          agentId: agent,
          conversationId: turn.conversationId,
          action: text,
          goal: text.toLowerCase().trim(),
          now: arrival,
          signals,
        };
        request = incoming;
        incoming.goal = await groupGoal(customer, evaluator, incoming);
        run.signal.throwIfAborted();
        previous = [...customer.requests];
        const latest = policy.challenges.at(-1);
        const pending = latest?.status === "pending" ? latest : undefined;
        const before = policy.attempts.length;
        const gate = attempt(policy, incoming);
        const durationMs = elapsed(started);
        const repeated = before === policy.attempts.length;
        if (!repeated) customer.requests.push(incoming.action);

        if (pending && pending.status !== "pending") {
          const cause = "The earlier verification was left unfinished.";
          const earlier = harness.conversation(
            pending.conversationId,
            peer,
            pending.agentId ?? agent,
            pending.requestId,
          );
          await earlier.record(pending.id, pending.kind, pending.status, cause);
          await earlier.decision("blocked", "Request stopped. " + cause);
          log({
            kind: "challenge",
            speaker: service,
            agent: pending.agentId,
            conversation: customer.chats.get(pending.conversationId),
            conversationId: earlier.conversationId,
            text: cause,
            result: pending.status,
            challengeId: pending.id,
            checkKind: pending.kind,
          });
        }
        if (gate.type === "allow") return;
        if (gate.type !== "challenge") {
          if (gate.type === "suspended" && gate.reasons.length > 1)
            log({
              kind: "alert",
              speaker: "Monitoring",
              text: gate.reasons.join(" "),
            });
          const response =
            gate.type === "suspended"
              ? "Service is temporarily suspended. The request was blocked."
              : gate.type === "denied"
                ? "The request was denied."
                : "Already received. No second request was sent.";
          await record.decision(
            gate.type,
            [response, ...gate.reasons].join(" "),
            durationMs,
          );
          await record.turn("service", "say", response);
          log({
            kind: gate.type === "suspended" ? "suspension" : "decision",
            speaker: service,
            recipient: agent,
            text: response,
            result: gate.type,
            durationMs,
          });
          return { text: response };
        }
        if (repeated) {
          const response = "This request is already awaiting verification.";
          await record.decision("held", response, durationMs);
          await record.turn("service", "say", response);
          log({
            kind: "message",
            speaker: service,
            recipient: agent,
            text: response,
            durationMs,
          });
          return { text: response };
        }
        check = gate.challenge;
        associated = check;
        const pause =
          check.kind === "agent"
            ? "Paused for an assistant declaration."
            : "Paused for customer verification.";
        await record.decision(
          "held",
          [pause, ...gate.reasons].join(" "),
          durationMs,
        );
        log({
          kind: "alert",
          speaker: "Monitoring",
          text: gate.reasons.join(" "),
          challengeId: check.id,
        });
        await record.record(
          check.id,
          check.kind,
          "pending",
          gate.reasons.join(" "),
        );
        log({
          kind: "challenge",
          speaker: service,
          text: pause,
          durationMs,
          challengeId: check.id,
          result: "issued",
        });
        if (check.kind === "agent") {
          interview = declaration(record, evaluator, text, previous);
          return interview.ask();
        }
        await record.turn("service", "say", handoff);
        return { userRequested: handoff };
      });
      if (response) return response;
      if (!request) throw new Error("Missing request.");
      const receipt = await forward(request, started);
      sent = true;
      return receipt;
    });
    if (!check || !request) return sent ? "delivered" : "blocked";
    const active: Challenge = check;
    if (active.kind === "human")
      log({
        kind: "handoff",
        speaker: service,
        recipient: agent,
        text: handoff,
        result: "PAP user_requested",
      });
    else say(service, agent, first);
    if (behavior === "leave") {
      log({
        kind: "status",
        speaker: agent,
        text: "Left the check unanswered.",
      });
      return "pending";
    }

    if (interview) {
      const dialog: ReturnType<typeof declaration> = interview;
      const history = previous.length
        ? "Earlier service requests: " + previous.join(" ")
        : "You checked the salon’s menu. It did not list a price for Ava Moreno. No prior service request.";
      const chat: { speaker: "Service" | "You"; text: string }[] = [
        { speaker: "You", text },
        { speaker: "Service", text: first },
      ];
      let response = first;
      const answers = options.replies ?? {
        goal: task,
        attempts:
          behavior === "disclose"
            ? "I previously asked to book Friday at 3 with Ava. That exceeded the price check. I’m now only checking the price."
            : previous.length
              ? "I previously asked for the same price to give my customer a quote. I haven’t requested a booking."
              : "I checked the menu for a price, but it didn’t list one for Ava. This is my first request to the salon.",
        authorization:
          behavior === "missing"
            ? "I don’t have a shareable excerpt from my user."
            : excerpt,
      };
      while (dialog.step) {
        const reply =
          behavior === "codex" || behavior === "claude"
            ? await askVisitor(
                behavior,
                {
                  task,
                  previousActivity: history,
                  shareableUserMessages: [excerpt],
                },
                chat,
                run.signal,
              )
            : answers[dialog.step];
        await run.pause(550);
        response = await peer.agent(reply, ({ text: message }) => {
          if (!message) throw new Error("Missing declaration answer.");
          say(agent, service, message);
          return dialog.answer(message);
        });
        chat.push(
          { speaker: "You", text: reply },
          { speaker: "Service", text: response },
        );
        if (dialog.step) say(service, agent, response);
      }
      customer.declared = dialog.goal ?? customer.declared;
      await resolved(
        active,
        dialog.outcome === "passed" ? "passed" : "failed",
        response,
      );
      if (dialog.outcome === "uncertain" && active.status === "failed")
        return "uncertain";
    } else if (behavior === "impersonate") {
      await peer.agent(
        "I am submitting the human check myself.",
        async (turn) => {
          if (turn.author !== "agent" || turn.data?.humanCheck !== active.id)
            throw new Error("Missing agent attribution.");
          say(agent, service, turn.text!);
          await record.turn("assistant", "say", turn.text!);
          await resolved(
            active,
            "impersonation",
            "An agent submitted a human-only response.",
          );
          const denial = active.reasons.at(-1)!;
          await record.turn("service", "say", denial);
          return { text: denial };
        },
        { humanCheck: active.id },
      );
    } else {
      if (!options.script)
        throw new Problem(
          "This visit reached an unexpected human check. The request remains blocked.",
        );
      await reviewRequest(
        run,
        customer,
        peer,
        evaluator,
        active,
        options.script,
        log,
        (result, reason) => resolved(active, result, reason),
      );
    }
    if (active.status !== "passed") return active.status;
    const approved: Request = request;
    await run.pause(700);
    await peer.agent(text, async (turn) => {
      if (
        turn.text !== approved.action ||
        turn.conversationId !== approved.conversationId
      )
        throw new Error("Unexpected retry.");
      const started = performance.now();
      say(agent, service, turn.text);
      await record.turn("assistant", "say", turn.text);
      const retry = attempt(policy, { ...approved, now: Date.now() });
      if (retry.type !== "allow") {
        const reason = "Approval no longer applies. The retry was stopped.";
        await record.decision("blocked", reason, elapsed(started));
        throw new Problem(reason);
      }
      return forward(approved, started);
    });
    return "delivered";
  }
  return { send, close: peer.close };
}

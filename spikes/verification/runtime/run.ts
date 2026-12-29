/** @file Owns the live transcript and the customer’s one pending browser interaction. */
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { createPolicy, summary } from "../policy/index.ts";
import { checkBrowser, testWidget } from "../protocol/browser.ts";
import type { Delivery } from "../protocol/pap.ts";
import type { Scenario } from "./scenarios.ts";

type Event = {
  kind:
    | "message"
    | "alert"
    | "decision"
    | "challenge"
    | "handoff"
    | "suspension"
    | "status";
  speaker: string;
  recipient?: string;
  text: string;
  client?: string;
  agent?: string;
  conversation?: string;
  challengeId?: string;
  result?: string;
  score?: number;
  checkKind?: "agent" | "human";
};
export type Log = (event: Event) => void;
export type Mode = "interactive" | "auto";
export type Reply = {
  action:
    | "browser"
    | "intent"
    | "clarifyIntent"
    | "approve"
    | "deny"
    | "clarify";
  answer?: string;
};
export type Review = {
  challengeId: string;
  client: string;
  agent: string;
  expiresAt: number;
  step:
    | "browser"
    | "intent"
    | "clarifyIntent"
    | "decision"
    | "clarify"
    | "result";
  prompt: string;
  why?: string;
  request?: string;
  requestLabel?: string;
  description?: string;
  earlier?: string;
  disagreement?: string;
  original?: string;
  result?:
    | "approved"
    | "denied"
    | "unresolved"
    | "expired"
    | "sent"
    | "notSent"
    | "unconfirmed";
  widget?: ReturnType<typeof testWidget>;
  autoAnswer?: Reply;
};

export class Customer {
  readonly id: string;
  readonly name: string;
  readonly policy = createPolicy();
  readonly chats = new Map<string, string>();
  readonly requests: string[] = [];
  readonly deliveries = new Set<string>();
  readonly inFlight = new Set<string>();
  readonly unconfirmed = new Set<string>();
  declared?: string;
  approved?: string;
  previous?: {
    decision: "approved" | "denied";
    request: string;
    explanation?: string;
  };
  lastReply = "";
  private observing = Promise.resolve();
  constructor(name: string, runId: string) {
    this.id = runId + "-" + name;
    this.name = name;
  }
  /** Serialize new observations for one customer, leaving salon calls and reviews in parallel. */
  observe<T>(action: () => Promise<T>): Promise<T> {
    const result = this.observing.then(action);
    this.observing = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  snapshot() {
    const { pending, ...counts } = summary(this.policy);
    const last = this.policy.attempts.at(-1);
    const check = this.policy.challenges.at(-1);
    const cleared = check?.status === "passed" && check.id === last?.requestId;
    const phase = counts.suspendedUntil
      ? "suspended"
      : (pending?.kind ??
        (!last
          ? "ordinary"
          : !last.allowed && !cleared
            ? "blocked"
            : this.deliveries.has(last.requestId)
              ? "ordinary"
              : this.unconfirmed.has(last.requestId)
                ? "unconfirmed"
                : "sending"));
    return {
      ...counts,
      id: this.id,
      name: this.name,
      phase,
      delivered: this.deliveries.size,
      inFlight: this.inFlight.size,
      unconfirmed: this.unconfirmed.size,
      blocked: this.policy.attempts.filter(
        (a) =>
          !a.allowed && a.requestId !== pending?.id && !(a === last && cleared),
      ).length,
    };
  }
}

export class Problem extends Error {}

export class Run {
  readonly id = randomUUID();
  readonly startedAt = Date.now();
  readonly clients: Customer[] = [];
  readonly events: Array<Event & { id: number; at: number }> = [];
  readonly messages: Array<
    Delivery & {
      at: number;
      client: string;
      agent: string;
      conversation: string;
    }
  > = [];
  readonly timings: Array<{
    at: number;
    operation: string;
    durationMs: number;
  }> = [];
  readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  readonly mode: Mode;
  readonly observer?: string;
  readonly scenario: Scenario;
  readonly origin: string;
  readonly publish: () => void;
  status: "running" | "waiting" | "complete" | "error" | "stopped" = "running";
  endedAt?: number;
  outcome?: string;
  review?: Review;
  readonly receipts = new Map<string, Review>();
  private reply?: (value: Reply | undefined) => void;
  private busy = false;
  constructor(
    scenario: Scenario,
    mode: Mode,
    origin: string,
    publish: () => void,
    observer?: string,
  ) {
    this.observer = observer;
    this.scenario = scenario;
    this.mode = mode;
    this.origin = origin;
    this.publish = publish;
  }
  get active() {
    return this.status === "running" || this.status === "waiting";
  }
  pause(ms: number) {
    return sleep(ms, undefined, { signal: this.signal });
  }
  add(name: string) {
    const customer = new Customer(name, this.id);
    this.clients.push(customer);
    return customer;
  }
  log(event: Event) {
    this.signal.throwIfAborted();
    this.events.push({ id: this.events.length + 1, at: Date.now(), ...event });
    this.publish();
  }
  snapshot(customerOnly: boolean, check?: string, observer?: string) {
    const visible =
      this.mode === "interactive"
        ? !customerOnly || !check || check === this.review?.challengeId
        : !customerOnly && (!this.observer || observer === this.observer);
    const review = visible
      ? this.review
      : customerOnly && check
        ? this.receipts.get(check)
        : undefined;
    return {
      id: this.id,
      scenario: this.scenario,
      mode: this.mode,
      status: this.status,
      startedAt: this.startedAt,
      endedAt: this.endedAt,
      outcome: customerOnly ? undefined : this.outcome,
      events: customerOnly ? [] : this.events,
      messages: customerOnly ? undefined : this.messages,
      timings: customerOnly ? undefined : this.timings,
      clients: customerOnly ? [] : this.clients.map((c) => c.snapshot()),
      review,
    };
  }
  /** A customer’s permission and the salon’s receipt arrive at different times. */
  delivery(checkId: string, result: "sent" | "unconfirmed" | "notSent") {
    const receipt = this.receipts.get(checkId);
    if (receipt?.result !== "approved") return;
    receipt.result = result;
    receipt.prompt =
      result === "sent"
        ? "Juniper Lane received the request. Check your assistant for the salon’s reply. Only the salon can confirm an appointment."
        : result === "notSent"
          ? "The visit ended before your assistant sent this request to Juniper Lane."
          : "We couldn’t confirm delivery. Check with your assistant before trying again.";
    this.publish();
  }
  end(status: "complete" | "stopped" | "error", outcome: string) {
    if (!this.active) return;
    for (const [id, receipt] of this.receipts) {
      if (receipt.result !== "approved") continue;
      const client = this.clients.find((c) => c.id === receipt.client);
      const attempted = client?.inFlight.has(id) || client?.unconfirmed.has(id);
      this.delivery(id, attempted ? "unconfirmed" : "notSent");
    }
    this.status = status;
    this.outcome = outcome;
    this.endedAt = Date.now();
    this.review = undefined;
    for (const client of this.clients) {
      for (const id of client.inFlight) client.unconfirmed.add(id);
      client.inFlight.clear();
    }
    this.reply?.(undefined);
    this.controller.abort();
    this.publish();
  }

  async ask(review: Review, autoAnswer?: Reply) {
    this.signal.throwIfAborted();
    if (this.reply)
      throw new Problem("There is already an active customer check.");
    const automated = this.mode === "auto";
    if (review.step === "browser")
      review.widget = testWidget(review.challengeId, automated);
    else if (automated) review.autoAnswer = autoAnswer;
    this.status = "waiting";
    this.review = review;
    const { promise, resolve } = Promise.withResolvers<Reply | undefined>();
    this.reply = resolve;
    const timeout = setTimeout(
      () => resolve(undefined),
      Math.max(0, review.expiresAt - Date.now()),
    );
    this.publish();
    const answer = await promise;
    clearTimeout(timeout);
    this.reply = undefined;
    this.signal.throwIfAborted();
    this.status = "running";
    return answer;
  }

  async submit(data: Record<string, unknown>) {
    const pending = this.reply;
    const review = this.review;
    if (
      this.busy ||
      !pending ||
      !review ||
      data.runId !== this.id ||
      data.challengeId !== review.challengeId ||
      Date.now() >= review.expiresAt
    )
      throw new Problem("This step has ended. Return to the current request.");
    const action = data.action;
    if (
      action !== "browser" &&
      action !== "intent" &&
      action !== "clarifyIntent" &&
      action !== "approve" &&
      action !== "deny" &&
      action !== "clarify"
    )
      throw new Problem("Choose an available option.");
    if (
      action === "deny"
        ? review.step === "browser" || review.step === "result"
        : action !== (review.step === "decision" ? "approve" : review.step)
    )
      throw new Problem("That action belongs to a different step.");
    const answer = typeof data.answer === "string" ? data.answer.trim() : "";
    if (
      action !== "deny" &&
      (!answer || answer.length > (action === "browser" ? 2048 : 800))
    )
      throw new Problem("Provide a response within the length limit.");
    this.busy = true;
    try {
      if (action === "browser") {
        const valid = await checkBrowser(answer, this.signal).catch(() => {
          throw new Problem(
            "Couldn’t reach Cloudflare. Retry the browser check.",
          );
        });
        if (!valid)
          throw new Problem("The browser response was invalid. Try again.");
      }
      if (this.reply !== pending || Date.now() >= review.expiresAt)
        throw new Problem("This step has ended.");
      pending({
        action,
        answer: action === "browser" || action === "deny" ? undefined : answer,
      });
      this.reply = undefined;
    } finally {
      this.busy = false;
    }
  }
}

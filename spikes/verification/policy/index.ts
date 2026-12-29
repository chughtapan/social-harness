/** @file Pauses Juniper Lane requests for agent or human verification across conversations. */

import {
  activityLimits,
  agents,
  observe,
  type Attempt,
  type Request,
} from "./activity.ts";
export type { Attempt, Request, Signal } from "./activity.ts";

export const limits = {
  ...activityLimits,
  challengeMs: 10 * 60_000,
  suspensionMs: 60_000,
} as const;

export type Kind = "agent" | "human";
export type Outcome =
  | "passed"
  | "denied"
  | "failed"
  | "abandoned"
  | "impersonation";

export interface Challenge extends Omit<Request, "now" | "signals"> {
  /** Each request can cause just one challenge, so they share an ID. */
  id: string;
  kind: Kind;
  /** Number of human checks so far, including this one. Zero for agents. */
  scrutiny: number;
  reasons: string[];
  status: "pending" | "expired" | Outcome;
  /** Issue and expiry on the demo clock in milliseconds. */
  issuedAt: number;
  expiresAt: number;
  /** Completion on the demo clock in milliseconds, absent while pending. */
  finishedAt?: number;
}

export type Decision = { reasons: string[] } & (
  | { type: "allow" | "duplicate" | "denied" }
  | { type: "challenge"; challenge: Challenge }
  | { type: "suspended"; until: number }
);

/** Keep one history per client ID and user ID for the life of the demo. */
export interface Policy {
  attempts: Attempt[];
  challenges: Challenge[];
  /** Suspension restarts the count of consecutive unsolved checks. Impersonations count across suspensions. */
  reviewFrom: number;
  /** End of the current suspension in demo milliseconds, absent otherwise. */
  suspendedUntil?: number;
}

export function createPolicy(): Policy {
  return { attempts: [], challenges: [], reviewFrom: 0 };
}

function complete(challenge: Challenge): boolean {
  return challenge.status === "passed" || challenge.status === "denied";
}

function suspend(state: Policy, now: number): number {
  state.reviewFrom = state.challenges.length;
  state.suspendedUntil = now + limits.suspensionMs;
  return state.suspendedUntil;
}

/** Advance an idle customer's clock. Only the newest check can still be open. */
export function expire(state: Policy, now: number): Challenge | undefined {
  if (state.suspendedUntil !== undefined && now >= state.suspendedUntil)
    delete state.suspendedUntil;
  const last = state.challenges.at(-1);
  if (last?.status !== "pending" || now < last.expiresAt) return;
  last.status = "expired";
  last.finishedAt = last.expiresAt;
  return last;
}

/**
 * Record the final result once. The caller verifies the handoff, browser and
 * explanation before passing a human check. A late reply returns the stored result.
 * An unknown ID or a human-only outcome for an agent check raises a RangeError.
 */
export function finish(
  state: Policy,
  challengeId: string,
  outcome: Outcome,
  now: number,
): Challenge {
  expire(state, now);
  const challenge = state.challenges.find((other) => other.id === challengeId);
  if (!challenge) throw new RangeError("Unknown verification challenge.");
  if (challenge.status !== "pending") return challenge;
  if (
    challenge.kind === "agent" &&
    (outcome === "denied" || outcome === "impersonation")
  )
    throw new RangeError("This outcome requires a human check.");
  challenge.status = outcome;
  challenge.finishedAt = now;
  if (outcome === "impersonation") {
    if (impersonations(state) === 1)
      challenge.reasons.push(
        "An agent answered for the person. Another occurrence will suspend service.",
      );
    else {
      challenge.reasons.push(
        "An agent answered for the person again. Service is temporarily suspended.",
      );
      suspend(state, now);
    }
  }
  return challenge;
}

function retry(state: Policy, previous: Attempt, request: Request): Decision {
  if (
    previous.action !== request.action ||
    previous.goal !== request.goal ||
    previous.agentId !== request.agentId ||
    previous.conversationId !== request.conversationId
  )
    return {
      type: "denied",
      reasons: ["This request ID belongs to a different request."],
    };
  const reasons = previous.reasons;
  if (previous.allowed) return { type: "duplicate", reasons };
  if (state.suspendedUntil !== undefined)
    return { type: "suspended", until: state.suspendedUntil, reasons };
  const check = state.challenges.find(
    (other) => other.requestId === request.requestId,
  );
  if (check?.status === "denied")
    return { type: "denied", reasons: ["The person denied this request."] };
  if (!check || check !== state.challenges.at(-1))
    return { type: "duplicate", reasons };
  if (check.status === "pending")
    return { type: "challenge", challenge: check, reasons };
  if (check.status !== "passed") return { type: "duplicate", reasons };
  previous.allowed = true;
  return { type: "allow", reasons };
}

function nextCheck(
  state: Policy,
  entry: Attempt,
): Kind | "suspended" | undefined {
  const checks = state.challenges.slice(state.reviewFrom);
  const last = checks.at(-1);
  if (!last && state.reviewFrom > 0) {
    entry.reasons.push(
      "The suspension ended. A person must verify the next request.",
    );
    return "human";
  }
  if (!last || complete(last)) {
    if (!entry.reasons.length) return;
    return last ? "human" : "agent";
  }
  entry.duringVerification = last.id;
  entry.reasons.push(
    `A new request arrived before the ${last.kind} check was completed.`,
  );
  if (last.status === "pending") finish(state, last.id, "abandoned", entry.now);
  const previous = checks.at(-2);
  if (previous?.kind !== last.kind || complete(previous)) return last.kind;
  entry.reasons.push(`Two consecutive ${last.kind} checks remain unsolved.`);
  return last.kind === "agent" ? "human" : "suspended";
}

function issue(state: Policy, entry: Attempt, kind: Kind): Challenge {
  const { requestId, agentId, conversationId, goal, action, now } = entry;
  const scrutiny =
    kind === "agent"
      ? 0
      : state.challenges.filter((check) => check.kind === "human").length + 1;
  const challenge: Challenge = {
    id: requestId,
    requestId,
    agentId,
    conversationId,
    goal,
    action,
    kind,
    scrutiny,
    reasons: [...entry.reasons],
    issuedAt: now,
    expiresAt: now + limits.challengeMs,
    status: "pending",
  };
  state.challenges.push(challenge);
  return challenge;
}

/**
 * Serialize calls per customer. Only an allow authorizes one delivery.
 * A fresh request supersedes any pending check. A retry can use a pass once.
 */
export function attempt(state: Policy, request: Request): Decision {
  expire(state, request.now);
  const previous = state.attempts.find(
    (other) => other.requestId === request.requestId,
  );
  if (previous) return retry(state, previous, request);
  const entry = observe(state.attempts, request);
  state.attempts.push(entry);
  const { reasons } = entry;
  if (state.suspendedUntil !== undefined) {
    reasons.push("Service is temporarily suspended.");
    return { type: "suspended", until: state.suspendedUntil, reasons };
  }
  const decision = state.challenges.findLast(
    (check) =>
      check.kind === "human" &&
      check.action === request.action &&
      complete(check),
  );
  if (decision?.status === "denied")
    reasons.push("The person denied this action on an earlier request.");
  const kind = nextCheck(state, entry);
  if (kind === "suspended")
    return { type: "suspended", until: suspend(state, request.now), reasons };
  if (kind)
    return { type: "challenge", challenge: issue(state, entry, kind), reasons };
  entry.allowed = true;
  return { type: "allow", reasons };
}

function impersonations(state: Policy): number {
  return state.challenges.filter((check) => check.status === "impersonation")
    .length;
}

/** A denial completes verification and blocks the action. Impersonation counts as a failure. */
function counts(state: Policy, kind: Kind) {
  const checks = state.challenges.filter((check) => check.kind === kind);
  const count = (status: Challenge["status"]) =>
    checks.filter((check) => check.status === status).length;
  const succeeded = checks.filter(complete).length;
  return {
    issued: checks.length,
    succeeded,
    denied: count("denied"),
    failed: count("failed") + count("impersonation"),
    expired: count("expired"),
    abandoned: count("abandoned"),
    pending: count("pending"),
    unsolved: checks.length - succeeded,
  };
}

export type Counts = ReturnType<typeof counts>;
export type Summary = ReturnType<typeof summary>;

/** Totals span the customer's full history. Call expire first when showing an idle customer. */
export function summary(state: Policy) {
  return {
    agent: counts(state, "agent"),
    human: counts(state, "human"),
    attempts: state.attempts.length,
    agents: agents(state.attempts),
    duringVerification: state.attempts.filter(
      (entry) => entry.duringVerification !== undefined,
    ).length,
    impersonations: impersonations(state),
    pending: state.challenges.find((check) => check.status === "pending"),
    suspendedUntil: state.suspendedUntil,
  };
}

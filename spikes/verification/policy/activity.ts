/** @file Detects repeated requests across one Juniper Lane customer's conversations. */

export const activityLimits = {
  windowMs: 60_000,
  agents: 3,
  conversations: 4,
  requests: 8,
} as const;

const signalReasons = {
  manual: "A reviewer requested verification.",
  deviation: "The request differs from the latest account of the task.",
  repeat: "Monitoring flagged repeated requests.",
};

export type Signal = keyof typeof signalReasons;
type Threshold = "agents" | "conversations" | "requests";

export interface Request {
  /** Assign a fresh ID to each request. Reuse it only for retries. */
  requestId: string;
  /** Absent when PAP supplies only the client and user IDs. */
  agentId?: string;
  conversationId: string;
  /** Requests for the same task share this key across conversations. */
  goal: string;
  /** Identifies the concrete action, including its terms, across request IDs. */
  action: string;
  /** Arrival on the demo clock in milliseconds. */
  now: number;
  /** Omit when the caller has no new alert for this request. */
  signals?: readonly Signal[];
}

export interface Attempt extends Request {
  reasons: string[];
  allowed: boolean;
  repeated: boolean;
  /** Local thresholds crossed by this request. An external alert leaves each count intact. */
  thresholds: Threshold[];
  /** The preceding unsolved check, including one that failed or expired, if any. */
  duringVerification?: string;
}

export function agents(requests: Request[]): string[] {
  const ids = requests.map((request) => request.agentId);
  return [...new Set(ids.filter((id) => id !== undefined))];
}

/** Only an alert for the same threshold and group starts a fresh count. */
function recent(
  attempts: Attempt[],
  request: Request,
  threshold: Threshold,
): Request[] {
  const since = request.now - activityLimits.windowMs;
  const requests = [request];
  for (let index = attempts.length - 1; index >= 0; index--) {
    const previous = attempts[index];
    if (!previous || previous.now <= since) break;
    if (threshold !== "requests" && previous.goal !== request.goal) continue;
    if (previous.thresholds.includes(threshold)) break;
    requests.push(previous);
  }
  return requests;
}

export function observe(attempts: Attempt[], request: Request): Attempt {
  const signals = new Set(request.signals);
  const reasons = Array.from(signals, (signal) => signalReasons[signal]);
  const agentCount = agents(recent(attempts, request, "agents")).length;
  const conversations = recent(attempts, request, "conversations");
  const conversationCount = new Set(
    conversations.map((other) => other.conversationId),
  ).size;
  const requestCount = recent(attempts, request, "requests").length;
  const thresholds: Threshold[] = [];
  const window = `in ${activityLimits.windowMs / 1000} seconds`;
  if (agentCount >= activityLimits.agents) {
    thresholds.push("agents");
    reasons.push(`${agentCount} agents pursued the same goal ${window}.`);
  }
  if (conversationCount >= activityLimits.conversations) {
    thresholds.push("conversations");
    reasons.push(
      `The same goal appeared across ${conversationCount} conversations ${window}.`,
    );
  }
  if (requestCount >= activityLimits.requests) {
    thresholds.push("requests");
    reasons.push(`The customer sent ${requestCount} requests ${window}.`);
  }
  return {
    ...request,
    reasons,
    allowed: false,
    repeated: thresholds.length > 0 || signals.has("repeat"),
    thresholds,
  };
}

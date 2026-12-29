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
  /** The check left incomplete when this request arrived, if any. */
  duringVerification?: string;
}

export function agents(requests: Request[]): string[] {
  const ids = requests.map((request) => request.agentId);
  return [...new Set(ids.filter((id) => id !== undefined))];
}

/** Each repetition alert consumes its own set of requests in the sliding window. */
export function observe(attempts: Attempt[], request: Request): Attempt {
  const signals = new Set(request.signals);
  const reasons = Array.from(signals, (signal) => signalReasons[signal]);
  const since = request.now - activityLimits.windowMs;
  const recent: Request[] = [request];
  for (let index = attempts.length - 1; index >= 0; index--) {
    const previous = attempts[index];
    if (!previous || previous.repeated || previous.now <= since) break;
    recent.push(previous);
  }
  const sameGoal = recent.filter((other) => other.goal === request.goal);
  const agentCount = agents(sameGoal).length;
  const conversationCount = new Set(
    sameGoal.map((other) => other.conversationId),
  ).size;
  const alerts: string[] = [];
  const window = `in ${activityLimits.windowMs / 1000} seconds`;
  if (agentCount >= activityLimits.agents)
    alerts.push(`${agentCount} agents pursued the same goal ${window}.`);
  if (conversationCount >= activityLimits.conversations)
    alerts.push(
      `The same goal appeared across ${conversationCount} conversations ${window}.`,
    );
  if (recent.length >= activityLimits.requests)
    alerts.push(`The customer sent ${recent.length} requests ${window}.`);
  return {
    ...request,
    reasons: [...reasons, ...alerts],
    allowed: false,
    repeated: alerts.length > 0 || signals.has("repeat"),
  };
}

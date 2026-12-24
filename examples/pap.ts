/** @file Call this adapter from a PAP server after it verifies the Session. */

type Submission = {
  conversationId: string;
  id: string;
  sender: { iss: string; sub: string; agent_id: string } | "server";
  message: {
    author?: { type: "agent" };
    text?: string;
    data?: Record<string, unknown>;
  };
};

type Result =
  | { type: "shadow" }
  | { type: "allowed" }
  | { type: "blocked"; feedback: string[] };

/** Use the same adapter for incoming messages and outgoing replies. */
export function connectPapServer({
  endpoint,
  apiKey,
  mode = "shadow",
}: {
  endpoint: string;
  apiKey: string;
  mode?: "shadow" | "enforce";
}) {
  if (mode !== "shadow" && mode !== "enforce") {
    throw new Error("Expected shadow or enforce");
  }
  const url = new URL("/pap/messages", endpoint);
  const pending = new Map<string, Promise<void>>();

  async function submit(body: string): Promise<Result> {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
      },
      body,
    });
    if (!response.ok) {
      throw new Error(`Social Harness returned HTTP ${response.status}`);
    }
    const result = await response.json();
    if (result?.type === "allowed") return { type: "allowed" };
    if (result?.type === "blocked" && Array.isArray(result.feedback)) {
      return { type: "blocked", feedback: result.feedback };
    }
    throw new Error("Unexpected response from Social Harness");
  }

  return function check(input: Submission): Promise<Result> {
    const { conversationId, id, sender, message } = input;
    // Copy only the verified identity claims, never the whole Session.
    const identity =
      sender === "server"
        ? sender
        : { iss: sender.iss, sub: sender.sub, agent_id: sender.agent_id };
    const body = JSON.stringify({
      conversationId,
      id,
      sender: identity,
      message: {
        author: message.author,
        text: message.text,
        data: message.data,
      },
    });
    // A fast reply must not reach the service before its opening message.
    const previous = pending.get(conversationId) ?? Promise.resolve();
    const decision = previous.then(() => submit(body));
    const done = decision
      .then(
        () => undefined,
        (error: unknown) => {
          if (mode === "shadow") console.error(error);
        },
      )
      .finally(() => {
        if (pending.get(conversationId) === done)
          pending.delete(conversationId);
      });
    pending.set(conversationId, done);
    return mode === "shadow" ? Promise.resolve({ type: "shadow" }) : decision;
  };
}

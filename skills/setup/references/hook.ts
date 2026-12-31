/**
 * @file Checks each reply of a PAP Server built on the TypeScript PAP SDK
 * with `sharness`, and answers a blocked client message with its feedback.
 */

import type {
  CompanyAgent,
  CompanyService,
  Reply,
  Turn,
} from "@datalayer/personal-agent-protocol/server";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

/** How long `sharness` has to answer one check. */
const CHECK_TIMEOUT_MS = 10_000;

/** The request header in which the proxy names the ID `sharness` knows a new conversation by. */
const CONVERSATION_HEADER = "sharness-conversation";

/** The request header in which the proxy gives the feedback of a blocked client message, percent-encoded. */
const FEEDBACK_HEADER = "sharness-feedback";

/** The reply a Client Agent receives when no reply of the Server Agent can be delivered. */
export const UNANSWERED = "The agent could not answer this message.";

/** The feedback for a reply that carries both text and data. */
const ONE_CONTENT = "Give a reply text or data, not both.";

/** What the hook needs to reach `sharness`. */
export interface HookOptions {
  /** The URL of `sharness`. */
  readonly sharnessUrl: string;
  /** The key for `sharness`. */
  readonly apiKey: string;
  /** Sends a request to `sharness`. */
  readonly send: (request: Request) => Promise<Response>;
  /** Records one line about a request `sharness` did not answer as expected. */
  readonly log: (line: string) => void;
}

/** The two wrappers that together check the replies of one PAP Server. */
export interface Hook {
  /** An agent that answers with `inner` and delivers only the replies `sharness` allows. */
  readonly agent: (inner: CompanyAgent) => CompanyAgent;
  /** `service` itself, which from then on keeps for the agent what the proxy tells the hook in a request. */
  readonly service: <T extends Pick<CompanyService, "handle">>(service: T) => T;
}

/**
 * The hook for `given`, or for the `sharness` that `SHARNESS_URL` and
 * `SHARNESS_PAP_API_KEY` name. `sections/hook.md` in the setup skill
 * describes what the hook does.
 */
export function enforcement(given?: HookOptions): Hook {
  const options = given ?? {
    sharnessUrl: setting("SHARNESS_URL"),
    apiKey: setting("SHARNESS_PAP_API_KEY"),
    send: fetch,
    log: console.error,
  };
  const requests = new AsyncLocalStorage<ProxyInstructions>();
  const lines = new Map<string, Promise<unknown>>();
  return {
    agent: (inner) => ({
      respond: (turn) => {
        const instructions = requests.getStore() ?? {};
        return inLine(lines, turn.conversationId, () =>
          answer(options, inner, turn, instructions),
        );
      },
    }),
    service: (service) => {
      const handle = service.handle.bind(service);
      service.handle = (request) => {
        const feedback = request.headers[FEEDBACK_HEADER];
        const instructions = {
          conversationId: request.headers[CONVERSATION_HEADER],
          feedback:
            feedback === undefined ? undefined : decodeURIComponent(feedback),
        };
        return requests.run(instructions, () => handle(request));
      };
      return service;
    },
  };
}

/** What the proxy tells the hook about the client message of one request. */
interface ProxyInstructions {
  /** The ID `sharness` knows the conversation by, for a message that starts one. */
  readonly conversationId?: string;
  /** The feedback of the message, when `sharness` blocked it. */
  readonly feedback?: string;
}

/** Exits the process when the environment variable `name` is not set. */
function setting(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    console.error(`Set ${name}.`);
    process.exit(1);
  }
  return value;
}

/** Runs `task` after every task already waiting for the same conversation, and resolves to its result. */
function inLine<Result>(
  lines: Map<string, Promise<unknown>>,
  conversationId: string,
  task: () => Promise<Result>,
): Promise<Result> {
  const earlier = lines.get(conversationId) ?? Promise.resolve();
  const result = earlier.then(task);
  const leave = () => {
    if (lines.get(conversationId) === last) {
      lines.delete(conversationId);
    }
  };
  const last: Promise<unknown> = result.then(leave, leave);
  lines.set(conversationId, last);
  return result;
}

/**
 * The replies to record for one turn: the agent's own when every check allows
 * them, and the feedback in their place when the proxy found the turn's
 * client message blocked.
 */
async function answer(
  options: HookOptions,
  inner: CompanyAgent,
  turn: Turn,
  instructions: ProxyInstructions,
): Promise<readonly Reply[]> {
  if (turn.opening === true) {
    return await inner.respond(turn);
  }
  if (instructions.feedback !== undefined) {
    return [{ text: instructions.feedback }];
  }
  const conversationId = instructions.conversationId ?? turn.conversationId;
  const replies = await inner.respond(turn);
  const first = await checkReplies(options, conversationId, replies);
  let { delivered, complete } = first;
  if (first.feedback.length > 0) {
    const retryReplies = await inner.respond(retry(turn, first.feedback));
    const second = await checkReplies(options, conversationId, retryReplies);
    delivered = [...delivered, ...second.delivered];
    complete = complete && second.complete && second.feedback.length === 0;
  }
  return complete ? delivered : [...delivered, { text: UNANSWERED }];
}

function retry(turn: Turn, feedback: readonly string[]): Turn {
  const lines = [
    "Your reply to this message was blocked and was not delivered.",
    ...feedback,
    "Answer the message again.",
    ...(turn.text === undefined ? [] : ["", turn.text]),
  ];
  return { ...turn, text: lines.join("\n") };
}

interface CheckedReplies {
  /** The replies to record: the allowed ones and those with no message to check. */
  readonly delivered: readonly Reply[];
  /** The feedback of each blocked reply. */
  readonly feedback: readonly string[];
  /** Whether no reply was kept back because it could not be checked. */
  readonly complete: boolean;
}

async function checkReplies(
  options: HookOptions,
  conversationId: string,
  replies: readonly Reply[],
): Promise<CheckedReplies> {
  const delivered: Reply[] = [];
  const feedback: string[] = [];
  let complete = true;
  for (const reply of replies) {
    if (reply.text !== undefined && reply.data !== undefined) {
      feedback.push(ONE_CONTENT);
      continue;
    }
    const message = contentOf(reply);
    if (message === undefined) {
      delivered.push(reply);
      continue;
    }
    const result = await check(options, conversationId, message);
    if (result === undefined) {
      complete = false;
    } else if (result.type === "blocked") {
      feedback.push(...result.feedback);
    } else {
      delivered.push(reply);
    }
  }
  return { delivered, feedback, complete };
}

type JsonObject = Readonly<Record<string, unknown>>;

/** What a PAP message says, as `sharness` accepts it. */
type Content = { readonly text: string } | { readonly data: JsonObject };

function contentOf(reply: Reply): Content | undefined {
  if (reply.text !== undefined) {
    return { text: reply.text };
  }
  return reply.data === undefined ? undefined : { data: reply.data };
}

type Result =
  | { readonly type: "allowed" }
  | { readonly type: "blocked"; readonly feedback: readonly string[] };

/**
 * Sends `sharness` one reply of the conversation and resolves to the result.
 * A check that gives none resolves to nothing and is logged in one line.
 */
async function check(
  options: HookOptions,
  conversationId: string,
  message: Content,
): Promise<Result | undefined> {
  const id = `reply_${randomUUID()}`;
  const request = new Request(new URL("/pap/messages", options.sharnessUrl), {
    method: "POST",
    headers: {
      authorization: `Bearer ${options.apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ conversationId, id, sender: "server", message }),
    signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
  });
  const subject = `reply ${id} in conversation ${conversationId}`;
  try {
    const response = await options.send(request);
    const result = response.ok
      ? resultOf(parseJson(await response.text()))
      : undefined;
    if (result !== undefined) {
      return result;
    }
    options.log(
      `Social Harness answered ${response.status} with no result for ${subject}`,
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    options.log(`Social Harness did not answer: ${reason} for ${subject}`);
  }
  return undefined;
}

function resultOf(body: unknown): Result | undefined {
  if (!isObject(body)) {
    return undefined;
  }
  if (body.type === "allowed") {
    return { type: "allowed" };
  }
  const { feedback } = body;
  if (body.type !== "blocked" || !Array.isArray(feedback)) {
    return undefined;
  }
  const lines = feedback.filter((line) => typeof line === "string");
  return { type: "blocked", feedback: lines };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
    // eslint-disable-next-line agent-code-guard/bare-catch -- Text that is not JSON is an answer here, not a failure.
  } catch {
    return undefined;
  }
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

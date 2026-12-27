/**
 * @file A hook that checks the replies of an existing PAP Server built on the
 * TypeScript PAP SDK, `@datalayer/personal-agent-protocol`. It is the half of
 * full enforcement inside the PAP Server. The proxy, `proxy.ts` in
 * `full-enforcement` mode, checks each client message before the PAP Server
 * receives it. The hook sends `sharness` each reply before it is recorded,
 * with `POST /pap/messages`, and acts on the result. It also answers a client
 * message the proxy found blocked.
 *
 * This is reference code: use it as it is, or adapt it to the owner's PAP
 * Server and keep the behaviour described here.
 *
 * Copy this file beside the PAP Server and wrap two values the server already
 * has: the agent it contributes at `CompanyAgents`, and the service it serves.
 *
 * ```ts
 * import { enforcement } from "./hook.ts";
 *
 * const hook = enforcement();
 * // Where the agent is contributed:
 * //   { point: CompanyAgents, value: hook.agent(yourAgent), options: { id: "agent" } }
 * // Where the service is served:
 * //   companyRequestListener(hook.service(buildCompany(config, { plugins })))
 * ```
 *
 * `enforcement()` reads these environment variables once, when it is called.
 *
 * - `SHARNESS_URL` is the base URL of `sharness`, without `/pap/messages`.
 * - `SHARNESS_PAP_API_KEY` is the key `sharness` expects.
 *
 * Run the PAP Server behind the proxy in `full-enforcement` mode, at an
 * address only the proxy reaches. `sharness` takes a reply only in a
 * conversation a client message has started there, so a reply to a message
 * that did not pass that proxy is kept back.
 *
 * An allowed reply passes as it is. A blocked reply is not recorded in the
 * conversation, so no Client Agent reads it. `sharness` keeps it, with its
 * result. The Server Agent receives the same turn again, with the feedback
 * at the start of its text, ahead of the client message's own, and answers
 * once more. When that answer is blocked too, the Client Agent reads a fixed
 * sentence, `UNANSWERED`, as the reply. A reply with both text and data is
 * blocked without a check, because `sharness` takes one or the other. A
 * reply is kept back when `sharness` cannot be reached, does not answer in
 * ten seconds or answers with an error: one line is logged and the Client
 * Agent reads `UNANSWERED`.
 *
 * The hook sends `sharness` each reply it checks once, as the server's, under
 * the PAP conversation ID. The replies to the message that starts a
 * conversation go under the ID the proxy names in the `Sharness-Conversation`
 * request header, because `sharness` learns the PAP Server's ID only after
 * them. A reply is checked before the SDK gives it an ID, so the hook gives
 * it one. The turns of one conversation run one at a time, so its replies
 * reach `sharness` in order. `UNANSWERED`, which the hook writes itself, is
 * not sent.
 *
 * The proxy forwards a client message that `sharness` blocked with the
 * feedback in the `Sharness-Feedback` request header. The Server Agent does
 * not receive that turn. The hook answers it with the feedback, which the PAP
 * Server records as the reply, so the Client Agent reads why its message was
 * blocked. The PAP Server records the blocked message as it records any
 * other, and a Server Agent that reads the PAP Server's stored events finds
 * it there. The feedback is not sent to `sharness`, which wrote it.
 *
 * The hook changes what the Server Agent receives in two cases only:
 * it gives a turn again after a blocked reply, and it keeps back the turn of
 * a blocked client message. A structured client message is the turn's `data`,
 * and a structured reply is a reply with `data`. The norms that say what each
 * may hold are the skill `sharness` serves at
 * `GET /pap/skills/norms/SKILL.md`: give it to the Server Agent the way it
 * already receives its instructions.
 *
 * The hook checks what the Server Agent says, not what it does. What the
 * agent did while it wrote a blocked reply stays done, and it may do it again
 * when it answers once more. Of a reply the hook checks the text or the data
 * and nothing else the reply holds, such as an operation or links, and a
 * reply with neither passes without a check. The hook does not check the
 * opening turn of a Direct Conversation, which no client message has started
 * in `sharness`, or a message the SDK writes without the agent, such as its
 * answer to a handoff request. The order of each conversation's turns is kept
 * in this process: run one process.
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
  readonly service: (service: CompanyService) => CompanyService;
}

/** The hook for `options`, or for what the environment variables describe. */
export function enforcement(given?: HookOptions): Hook {
  const options = given ?? {
    sharnessUrl: setting("SHARNESS_URL"),
    apiKey: setting("SHARNESS_PAP_API_KEY"),
    send: fetch,
    log: console.error,
  };
  const requests = new AsyncLocalStorage<Told>();
  const lines = new Map<string, Promise<unknown>>();
  return {
    agent: (inner) => ({
      respond: (turn) => {
        const told = requests.getStore() ?? {};
        return inLine(lines, turn.conversationId, () =>
          answer(options, inner, turn, told),
        );
      },
    }),
    service: (service) => {
      const handle = service.handle.bind(service);
      service.handle = (request) => {
        const feedback = request.headers[FEEDBACK_HEADER];
        const told = {
          conversationId: request.headers[CONVERSATION_HEADER],
          feedback:
            feedback === undefined ? undefined : decodeURIComponent(feedback),
        };
        return requests.run(told, () => handle(request));
      };
      return service;
    },
  };
}

/** What the proxy tells the hook about the client message of one request. */
interface Told {
  /** The ID `sharness` knows the conversation by, for a message that starts one. */
  readonly conversationId?: string;
  /** The feedback of the message, when `sharness` blocked it. */
  readonly feedback?: string;
}

/** The value of the environment variable `name`. The process stops when it is not set. */
function setting(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    console.error(`Set ${name}. The top of hook.ts says what it holds.`);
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
  told: Told,
): Promise<readonly Reply[]> {
  if (turn.opening === true) {
    return await inner.respond(turn);
  }
  if (told.feedback !== undefined) {
    return [{ text: told.feedback }];
  }
  const conversationId = told.conversationId ?? turn.conversationId;
  const first = await checkReplies(
    options,
    conversationId,
    await inner.respond(turn),
  );
  if (first.feedback.length === 0) {
    return first.complete
      ? first.delivered
      : [...first.delivered, { text: UNANSWERED }];
  }
  const second = await checkReplies(
    options,
    conversationId,
    await inner.respond(retry(turn, first.feedback)),
  );
  const delivered = [...first.delivered, ...second.delivered];
  const complete =
    first.complete && second.complete && second.feedback.length === 0;
  return complete ? delivered : [...delivered, { text: UNANSWERED }];
}

/** `turn` as the agent receives it after `feedback` blocked its reply. */
function retry(turn: Turn, feedback: readonly string[]): Turn {
  const lines = [
    "Your reply to this message was blocked and was not delivered.",
    ...feedback,
    "Answer the message again.",
    ...(turn.text === undefined ? [] : ["", turn.text]),
  ];
  return { ...turn, text: lines.join("\n") };
}

/** What became of the replies of one answer. */
interface Checked {
  /** The replies to record: the allowed ones and those with no message to check. */
  readonly delivered: readonly Reply[];
  /** The feedback of each blocked reply. */
  readonly feedback: readonly string[];
  /** Whether no reply was kept back because it could not be checked. */
  readonly complete: boolean;
}

/** Sends `sharness` each of `replies` in order and sorts them by result. */
async function checkReplies(
  options: HookOptions,
  conversationId: string,
  replies: readonly Reply[],
): Promise<Checked> {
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

/** The text of a reply, or its data when it has no text, or nothing when it has neither. */
function contentOf(reply: Reply): Content | undefined {
  if (reply.text !== undefined) {
    return { text: reply.text };
  }
  return reply.data === undefined ? undefined : { data: reply.data };
}

/** What `sharness` decided about a message. */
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
  const found = await options.send(request).then(
    async (response) => {
      const result = response.ok
        ? resultOf(parsed(await response.text()))
        : undefined;
      return result ?? `answered ${response.status} with no result`;
    },
    (error: unknown) =>
      `did not answer: ${error instanceof Error ? error.message : String(error)}`,
  );
  if (typeof found !== "string") {
    return found;
  }
  options.log(
    `Social Harness ${found} for reply ${id} in conversation ${conversationId}`,
  );
  return undefined;
}

/** The result in the body of a response from `sharness`, or nothing when the body holds none. */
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

/** The value `text` holds as JSON, or nothing when it is not JSON. */
function parsed(text: string): unknown {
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

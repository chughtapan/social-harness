/**
 * @file A hook that adds enforcement to an existing PAP Server built on the
 * TypeScript PAP SDK, `@datalayer/personal-agent-protocol`. The PAP Server
 * sends `sharness` each client message before the Server Agent receives it and
 * each reply before it is recorded, with `POST /pap/messages`, and acts on the
 * result of each check.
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
 * - `SHARNESS_PAP_API_KEY` is the key `sharness` expects on
 *   `POST /pap/messages` and `GET /pap/tasks`.
 * - `SHARNESS_UNAVAILABLE` says what happens to a message when `sharness`
 *   cannot be reached, does not answer in ten seconds or answers with an
 *   error. `refuse`, the default, keeps the message back and answers with a
 *   fixed text. `deliver` lets the message through unchecked.
 *
 * A blocked client message does not reach the Server Agent. The Client Agent
 * receives the feedback as the reply, recorded in the conversation like any
 * other reply. A blocked reply is not recorded, so no Client Agent reads it.
 * The Server Agent receives the same turn again, with the feedback and the
 * client message as its text, and answers once more. When that answer is
 * blocked too, the Client Agent receives `UNANSWERED`. An allowed message
 * passes as it is.
 *
 * Each message is sent once, with the `iss`, `sub` and `agent_id` of the
 * Session JWT that the SDK verified for the request, and with the PAP
 * conversation ID. A client message keeps its request ID. A reply is checked
 * before the SDK gives it an ID, so the hook gives it one. The turns of one
 * conversation run one at a time, so its messages reach `sharness` in order.
 * The texts the hook writes itself, feedback included, are not sent.
 *
 * The hook marks each response with the `Sharness-Checked` header. The shadow
 * proxy, `proxy.ts`, copies nothing from a marked response, so a PAP Server
 * with the hook can stay behind the proxy, or the proxy can be removed.
 *
 * A Client Agent discovers the norms of `sharness` through the PAP Server's
 * own discovery. The service lists the skills that `GET /pap/tasks` of
 * `sharness` lists in its tasks response, after the PAP Server's own skills.
 * A PAP Server that lists nothing in a tasks response gets a tasks endpoint
 * that lists those skills alone, without verifying the Session, and names it
 * as `tasks.endpoint` in `poppy.json`. The service answers each `GET` under
 * `/pap/skills/` with what `sharness` serves there, the skill's text, so that
 * path must reach the PAP Server at its public address. When `sharness` does
 * not answer with its skills, the Client Agent receives the PAP Server's own
 * tasks response and one line is logged. The SDK's `skills` configuration is
 * not used for this: it would fix the norms when the PAP Server starts, and
 * would keep the PAP Server from starting while `sharness` is away.
 *
 * The hook does not check a message a person wrote, the opening turn of a
 * Direct Conversation, or a message the SDK writes without the agent, such as
 * its answer to a handoff request. The SDK records a blocked client message
 * in the conversation, where only the Client Agent that sent it reads it. The
 * line of each conversation is kept in this process: run one process.
 */

import type {
  CompanyAgent,
  CompanyRequest,
  CompanyResponse,
  CompanyService,
  Reply,
  Turn,
} from "@datalayer/personal-agent-protocol/server";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

/** How long `sharness` has to answer one check. */
const CHECK_TIMEOUT_MS = 10_000;

/** How long `sharness` has to list its skills or to return the text of one. */
const SKILL_TIMEOUT_MS = 3000;

/** The path of a PAP Server's discovery document. */
const DISCOVERY_PATH = "/.well-known/poppy.json";

/** The path under which `sharness` serves the text of its skills, there and at the PAP Server's public address. */
const SKILLS_PATH = "/pap/skills/";

/** The response header that says the PAP Server sends its own messages to `sharness`. */
export const CHECKED_HEADER = "sharness-checked";

/** The reply a Client Agent receives when no reply of the Server Agent can be delivered. */
export const UNANSWERED = "The agent could not answer this message.";

/** The reply a Client Agent receives when its message is kept back because it could not be checked. */
export const UNCHECKED =
  "This message could not be checked. Send it again later.";

/** What the hook needs to send checks and to act on a check that fails. */
export interface HookOptions {
  /** The URL of Social Harness. */
  readonly sharnessUrl: string;
  /** The key for `POST /pap/messages` and `GET /pap/tasks`. */
  readonly apiKey: string;
  /** What happens to a message that could not be checked. */
  readonly whenUnavailable: "refuse" | "deliver";
  /** Sends a request to Social Harness. */
  readonly send: (request: Request) => Promise<Response>;
  /** Records one line about a request `sharness` did not answer as expected. */
  readonly log: (line: string) => void;
}

/** The two wrappers that together enforce the results of `sharness` in one PAP Server. */
export interface Hook {
  /** An agent that answers with `inner` and checks each message on the way in and out. */
  readonly agent: (inner: CompanyAgent) => CompanyAgent;
  /** `service`, with each request's sender and ID kept for the agent while the request is handled, and with the norms skill in what it lists. */
  readonly service: (service: CompanyService) => CompanyService;
}

/** The hook for `options`, or for what the environment variables describe. */
export function enforcement(given?: HookOptions): Hook {
  const options = given ?? fromEnvironment();
  const posted = new AsyncLocalStorage<Posted>();
  const lines = new Map<string, Promise<unknown>>();
  return {
    agent: (inner) => ({
      respond: (turn) =>
        inLine(lines, turn.conversationId, () =>
          answer(options, inner, turn, posted.getStore()),
        ),
    }),
    service: (service) => {
      const handle = async (request: CompanyRequest) => {
        const { pathname } = new URL(request.url);
        const reads = request.method === "GET";
        if (reads && pathname.startsWith(SKILLS_PATH)) {
          return marked(await skillText(options, pathname));
        }
        const message = postedMessage(request);
        const response = await (message === undefined
          ? service.handle(request)
          : posted.run(message, () => service.handle(request)));
        const { tasksEndpoint } = service.config;
        return marked(
          reads
            ? await withNormsSkill(options, tasksEndpoint, pathname, response)
            : response,
        );
      };
      return new Proxy(service, {
        get: (target, name) => {
          // The service reads its private fields, so its members run on the service itself.
          const member: unknown = Reflect.get(target, name, target);
          if (name === "handle") {
            return handle;
          }
          return typeof member === "function"
            ? (...given: unknown[]): unknown =>
                Reflect.apply(member, target, given)
            : member;
        },
      });
    },
  };
}

/** Who sent the client message of the request being handled, and the request's ID. */
interface Posted {
  readonly sender: Sender;
  readonly id: string;
}

/** The `iss`, `sub` and `agent_id` of a Session JWT. */
type Sender = Readonly<Record<string, string>>;

/**
 * What a `POST` says about its client message, or nothing when it carries no
 * Session JWT or no request ID. The SDK verifies the Session before it calls
 * the agent, so the agent reads only a verified sender.
 */
function postedMessage(request: CompanyRequest): Posted | undefined {
  if (request.method !== "POST" || request.body === undefined) {
    return undefined;
  }
  const session = request.headers["poppy-session"] ?? "";
  const claims = parsed(
    Buffer.from(session.split(".")[1] ?? "", "base64url").toString(),
  );
  const body = parsed(Buffer.from(request.body).toString());
  if (!isObject(claims) || !isObject(body) || typeof body.id !== "string") {
    return undefined;
  }
  const { iss, sub, agent_id: agentId } = claims;
  if (typeof iss !== "string" || typeof sub !== "string") {
    return undefined;
  }
  const sender: Sender =
    typeof agentId === "string"
      ? { iss, sub, agent_id: agentId }
      : { iss, sub };
  return { sender, id: body.id };
}

/** `response` with the header that tells the shadow proxy to copy nothing from it. */
function marked(response: CompanyResponse): CompanyResponse {
  return {
    ...response,
    headers: { ...response.headers, [CHECKED_HEADER]: "1" },
  };
}

/** The response of `sharness` to a request for the text of the skill at `pathname`. */
async function skillText(
  options: HookOptions,
  pathname: string,
): Promise<CompanyResponse> {
  const request = new Request(new URL(pathname, options.sharnessUrl), {
    signal: AbortSignal.timeout(SKILL_TIMEOUT_MS),
  });
  return await options.send(request).then(
    async (response) => ({
      status: response.status,
      body: await response.text(),
      headers: {
        "content-type": response.headers.get("content-type") ?? "text/plain",
      },
    }),
    () => ({ status: 502, headers: {} }),
  );
}

/**
 * The service's discovery document or tasks response at `pathname`, with the
 * norms skill where a Client Agent looks for it: the document names
 * `tasksEndpoint`, and the tasks response lists the skills of `sharness`
 * after the PAP Server's own. Any other response is returned as it is.
 */
async function withNormsSkill(
  options: HookOptions,
  tasksEndpoint: string,
  pathname: string,
  response: CompanyResponse,
): Promise<CompanyResponse> {
  const lists = pathname === new URL(tasksEndpoint).pathname;
  const missing = lists && response.status === 404;
  const own = missing ? {} : response.body;
  if (!(response.status === 200 || missing) || !isObject(own)) {
    return response;
  }
  if (pathname === DISCOVERY_PATH) {
    const tasks = { endpoint: tasksEndpoint };
    return isObject(own.tasks)
      ? response
      : { ...response, body: { ...own, tasks } };
  }
  const listed = lists ? await sharnessSkills(options) : undefined;
  if (listed === undefined) {
    return response;
  }
  const index = isObject(own.skill_index) ? own.skill_index : {};
  const skills: readonly unknown[] = Array.isArray(index.skills)
    ? index.skills
    : [];
  const merged = { ...listed, ...index, skills: [...skills, ...listed.skills] };
  const body = { ...own, skill_index: merged };
  return missing ? { status: 200, headers: {}, body } : { ...response, body };
}

/** The skill index of a tasks response. */
interface SkillIndex extends JsonObject {
  readonly skills: readonly unknown[];
}

/**
 * The skill index `sharness` returns from `GET /pap/tasks`, or nothing when
 * it does not answer with one, which is logged in one line.
 */
async function sharnessSkills(
  options: HookOptions,
): Promise<SkillIndex | undefined> {
  const request = new Request(new URL("/pap/tasks", options.sharnessUrl), {
    headers: { authorization: `Bearer ${options.apiKey}` },
    signal: AbortSignal.timeout(SKILL_TIMEOUT_MS),
  });
  const listed = await options.send(request).then(
    async (response) => {
      const body = parsed(await response.text());
      const index = isObject(body) ? skillIndex(body.skill_index) : undefined;
      return response.ok && index !== undefined
        ? index
        : `answered ${response.status}`;
    },
    (error: unknown) =>
      `did not answer: ${error instanceof Error ? error.message : String(error)}`,
  );
  if (typeof listed !== "string") {
    return listed;
  }
  options.log(`Social Harness ${listed} for the skills it lists`);
  return undefined;
}

/** `index` as a skill index, or nothing when it is not one. */
function skillIndex(index: unknown): SkillIndex | undefined {
  if (!isObject(index) || !Array.isArray(index.skills)) {
    return undefined;
  }
  const skills: readonly unknown[] = index.skills;
  return { ...index, skills };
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

/** The replies to record for one turn: the agent's own when every check allows them. */
async function answer(
  options: HookOptions,
  inner: CompanyAgent,
  turn: Turn,
  posted?: Posted,
): Promise<readonly Reply[]> {
  if (turn.author === "human" || turn.opening === true) {
    return await inner.respond(turn);
  }
  const { conversationId } = turn;
  const message = contentOf(turn);
  if (message !== undefined) {
    const result =
      posted === undefined
        ? unidentified(options, conversationId)
        : await check(options, { conversationId, ...posted, message });
    if (result.type === "blocked") {
      return [{ text: result.feedback.join("\n") }];
    }
    if (result.type === "unavailable" && options.whenUnavailable === "refuse") {
      return [{ text: UNCHECKED }];
    }
  }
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

/** The result for a client message whose request named no sender, which is logged in one line. */
function unidentified(options: HookOptions, conversationId: string): Result {
  options.log(
    `A message in conversation ${conversationId} reached the agent outside a request the hook's service handled`,
  );
  return { type: "unavailable" };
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
    const message = contentOf(reply);
    const result: Result =
      message === undefined
        ? { type: "allowed" }
        : await check(options, {
            conversationId,
            id: `reply_${randomUUID()}`,
            sender: "server",
            message,
          });
    if (result.type === "blocked") {
      feedback.push(...result.feedback);
    } else if (
      result.type === "allowed" ||
      options.whenUnavailable === "deliver"
    ) {
      delivered.push(reply);
    } else {
      complete = false;
    }
  }
  return { delivered, feedback, complete };
}

type JsonObject = Readonly<Record<string, unknown>>;

/** What a PAP message says, as Social Harness accepts it. */
type Content = { readonly text: string } | { readonly data: JsonObject };

/** The text of a turn or a reply, or its data when it has no text, or nothing when it has neither. */
function contentOf(message: Turn | Reply): Content | undefined {
  if (message.text !== undefined) {
    return { text: message.text };
  }
  return message.data === undefined ? undefined : { data: message.data };
}

/** What `sharness` decided about a message, or that it decided nothing. */
type Result =
  | { readonly type: "allowed" }
  | { readonly type: "blocked"; readonly feedback: readonly string[] }
  | { readonly type: "unavailable" };

/** The body of one `POST /pap/messages` request. */
interface Submission {
  readonly conversationId: string;
  readonly id: string;
  readonly sender: Sender | "server";
  readonly message: Content;
}

/** Sends `sharness` one message and resolves to the result. A check that fails is logged in one line. */
async function check(
  options: HookOptions,
  submission: Submission,
): Promise<Result> {
  const request = new Request(new URL("/pap/messages", options.sharnessUrl), {
    method: "POST",
    headers: {
      authorization: `Bearer ${options.apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(submission),
    signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
  });
  const result = await options
    .send(request)
    .then(async (response) =>
      response.ok
        ? (resultOf(parsed(await response.text())) ?? "sent no result")
        : `answered ${response.status}`,
    )
    .catch(
      (error: unknown) =>
        `did not answer: ${error instanceof Error ? error.message : String(error)}`,
    );
  if (typeof result !== "string") {
    return result;
  }
  options.log(
    `Social Harness ${result} for message ${submission.id} in conversation ${submission.conversationId}`,
  );
  return { type: "unavailable" };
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

/** The options that the environment variables describe, with the checks sent by `fetch`. */
function fromEnvironment(): HookOptions {
  const whenUnavailable = process.env.SHARNESS_UNAVAILABLE ?? "refuse";
  if (whenUnavailable !== "refuse" && whenUnavailable !== "deliver") {
    console.error(
      "Set SHARNESS_UNAVAILABLE to refuse or deliver. The top of hook.ts says what it holds.",
    );
    process.exit(1);
  }
  return {
    sharnessUrl: setting("SHARNESS_URL"),
    apiKey: setting("SHARNESS_PAP_API_KEY"),
    whenUnavailable,
    send: (request) => fetch(request),
    log: console.error,
  };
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

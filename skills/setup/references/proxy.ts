/**
 * @file A reverse proxy in front of an existing PAP Server. It sends
 * `sharness` the messages of each conversation with `POST /pap/messages`, in
 * one of three modes.
 *
 * - `shadow`: the proxy forwards every request and copies to `sharness` each
 *   client message and each reply a Client Agent reads. No result reaches a
 *   Client Agent or the Server Agent, and the PAP Server needs no change.
 * - `client-enforcement`: the proxy holds each client message until
 *   `sharness` allows it, and answers a blocked one itself. It copies replies
 *   as in shadow mode, so no result changes what the Server Agent says, and
 *   the PAP Server needs no change. It lists the norms skill of `sharness`
 *   among the skills the PAP Server lists.
 * - `full-enforcement`: the proxy checks client messages and lists skills as
 *   in `client-enforcement`, and works with the hook, `hook.ts` or `hook.py`,
 *   inside the PAP Server. The hook checks each reply, and answers a blocked
 *   client message with its feedback, in the conversation.
 *
 * This is reference code: run it as it is, or adapt it to the owner's setup
 * and keep the behaviour described here.
 *
 * Run `node proxy.ts` with Node 24 at the PAP Server's public address, behind
 * TLS termination, and move the PAP Server to another address. With
 * enforcement, only the proxy may reach that address. Shadow mode needs no
 * package. The enforcement modes need the PAP SDK, installed in the proxy's
 * folder in a package of type `module`:
 *
 * ```sh
 * npm init -y
 * npm pkg set type=module
 * npm install "@datalayer/personal-agent-protocol"
 * ```
 *
 * The proxy reads these environment variables once, when it starts.
 *
 * - `PROXY_UPSTREAM` is the PAP Server's new address, such as
 *   `http://127.0.0.1:8080`.
 * - `PROXY_PORT` is the port the proxy listens on.
 * - `PROXY_PATH` is the path of the conversations endpoint, such as
 *   `/poppy/conversations`. Requests outside it carry no message.
 * - `SHARNESS_URL` is the base URL of `sharness`, without `/pap/messages`.
 * - `SHARNESS_PAP_API_KEY` is the key `sharness` expects.
 * - `PROXY_MODE` is `shadow`, the default, `client-enforcement` or
 *   `full-enforcement`.
 *
 * In every mode the proxy keeps each request's path, query, body and `Host`,
 * so the PAP Server verifies the Session the Client Agent signed. It sends
 * each request once and never retries, because a Session is accepted once.
 * `sharness` takes an agent's message that has either text or data. The proxy
 * sends it no other message: none whose `author.type` is `human`, and none
 * with both or with neither.
 *
 * In `shadow` mode the proxy copies a client message only after the PAP
 * Server, which verifies the Session, accepts the request. It sees a reply
 * when a Client Agent reads it, in the response to a `POST`, in a page of
 * events or in an event stream, and copies it then. A reply that no Client
 * Agent reads is not copied, and a reply read late is copied after the client
 * messages sent before it was read. No response waits for a copy. A copy
 * that fails is logged. A reply whose copy failed is copied again the next
 * time it is read. A client message is not. The proxy changes no response, so
 * Client Agents discover what the PAP Server lists and nothing more.
 *
 * In both enforcement modes the proxy sends `sharness` each client message
 * before the PAP Server receives it and waits for the result. An allowed
 * message is forwarded as the Client Agent sent it. When `sharness` gives no
 * result in ten seconds, the message is not forwarded and the Client Agent
 * receives HTTP 503 with `temporarily_unavailable`. A message that `sharness`
 * does not take is not forwarded either: the Client Agent receives HTTP 400
 * with `invalid_request`. No response names `sharness`.
 *
 * The Server Agent receives no blocked message. In `client-enforcement` mode
 * the proxy does not forward one: the Client Agent receives HTTP 422 with the
 * error `message_blocked` and the feedback as `error_description`, and
 * nothing about the message is in the conversation. A PAP client shows its
 * agent the error and not the description, so a Client Agent built on the PAP
 * SDK learns that the message was blocked and not why. In `full-enforcement`
 * mode the proxy forwards a blocked message with its feedback in the
 * `Sharness-Feedback` request header, and the hook records the feedback as
 * the reply in place of the Server Agent's. The Client Agent reads it as it
 * reads any reply.
 *
 * The proxy has to know who sent a message before the PAP Server has seen
 * it, so in both enforcement modes it verifies the Session JWT itself, with
 * the PAP SDK. It verifies the signature against the keys the Client Agent
 * publishes, and that the JWT is fresh and signed for this request. It
 * fetches the keys over HTTPS, from public addresses only, so it needs
 * outbound HTTPS. A request that fails gets HTTP 400 with `invalid_session`.
 * The audience and a reused JWT are left to the PAP Server, which checks
 * them for every request it receives. `sharness` keeps an allowed message
 * that the PAP Server then refuses.
 *
 * A first message has no conversation ID until the PAP Server accepts it, so
 * the proxy sends it to `sharness` under an ID made from the sender and the
 * request ID. When the PAP Server accepts the message, the proxy gives
 * `sharness` the PAP Server's conversation ID as an alias, with
 * `POST /pap/conversations`, and only then passes the response on. Every
 * later message goes under the PAP Server's ID. When `sharness` does not take
 * the alias, the Client Agent receives HTTP 503 in place of the response.
 * The Client Agent sends the request again with the same request ID, and the
 * PAP Server answers as it did the first time.
 *
 * In both enforcement modes a Client Agent discovers the norms of `sharness`
 * through the PAP Server's own discovery. The proxy adds the skills that
 * `GET /pap/tasks` of `sharness` lists to the PAP Server's tasks response,
 * after the PAP Server's own skills, and changes nothing else in it. It
 * learns where the tasks endpoint is from `tasks.endpoint` in each
 * `poppy.json` the PAP Server returns, and reads that document from the PAP
 * Server itself when it has seen none. When the PAP Server names no tasks
 * endpoint, the proxy answers at the path `tasks` beside the conversations
 * endpoint, `/poppy/tasks` for `/poppy/conversations`, with those skills
 * alone, without verifying the Session, and names that endpoint as
 * `tasks.endpoint` in the `poppy.json` it returns. It sends each `GET` under
 * `/pap/skills/` to `sharness`, which serves the skill's text there, so that
 * path must reach the proxy at the public address. When `sharness` does not
 * answer with its skills in three seconds, the Client Agent receives what the
 * PAP Server itself answers, a 404 when it has no tasks endpoint, and one
 * line is logged.
 *
 * In `full-enforcement` mode the proxy reads no reply. With each first
 * message it names the ID that `sharness` knows the new conversation by to
 * the hook, in the `Sharness-Conversation` request header, because the hook
 * checks the replies to that message before the PAP Server's ID has its
 * alias. The proxy removes both headers it writes for the hook from every
 * request a client sends, in every mode, so only the proxy tells the hook
 * anything.
 *
 * The proxy remembers the result of each message it has sent `sharness`, the
 * last 100,000, so that it sends each message once: a message that arrives
 * again, such as a reply a Client Agent reads again, has the result it had.
 * It keeps this, and the order of each conversation's messages, in memory:
 * run one process. After a restart it remembers no message, so one that
 * arrives again is sent to `sharness` again, which records and checks it a
 * second time.
 *
 * The proxy does not handle WebSocket upgrades, and it holds each request
 * body in memory.
 */

import type { ResolveClient } from "@datalayer/personal-agent-protocol/server";
import { createHash } from "node:crypto";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";

/** How many copied message IDs the proxy remembers. */
const COPIED_LIMIT = 100_000;

/** How long `sharness` has to answer one message. */
const COPY_TIMEOUT_MS = 10_000;

/** How long `sharness` has to list its skills or to return the text of one. */
const SKILL_TIMEOUT_MS = 3000;

/** The request header that names, to the hook in the PAP Server, the ID `sharness` knows a new conversation by. */
const CONVERSATION_HEADER = "sharness-conversation";

/** The request header that gives the hook the feedback of the blocked client message its request carries, percent-encoded. */
const FEEDBACK_HEADER = "sharness-feedback";

/** The path of a PAP Server's discovery document. */
const DISCOVERY_PATH = "/.well-known/poppy.json";

/** The path under which `sharness` serves the text of its skills, there and at the public address. */
const SKILLS_PATH = "/pap/skills/";

/** Headers that belong to one connection and are not forwarded. */
const HOP_BY_HOP = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

/** Sends one HTTP request and resolves to its response. */
export type Send = (request: Request) => Promise<Response>;

/** Who sent a client message: the `iss`, `sub` and `agent_id` of its Session JWT. */
type Sender = Readonly<Record<string, string>>;

/** Resolves to the sender that the Session JWT of `request`, sent to `url`, names. Rejects when the JWT does not verify. */
export type VerifySession = (request: Request, url: URL) => Promise<Sender>;

/** A mode that forwards every message and copies it to `sharness`. */
interface Shadow {
  readonly mode: "shadow";
}

/** A mode that keeps a client message from the PAP Server until `sharness` allows it. */
interface Enforcing {
  readonly mode: "client-enforcement" | "full-enforcement";
  /** Verifies the Session of a client message. */
  readonly verifySession: VerifySession;
}

/** The mode a proxy runs in, with what the mode needs. */
export type ProxyMode = Shadow | Enforcing;

/** What a proxy needs to reach the PAP Server and `sharness`. */
export interface ProxyConnections {
  /** The origin of the PAP Server. */
  readonly upstream: string;
  /** The path of the conversations endpoint. */
  readonly conversationsPath: string;
  /** The URL of `sharness`. */
  readonly sharnessUrl: string;
  /** The key for `sharness`. */
  readonly apiKey: string;
  /** Sends a request to the PAP Server. */
  readonly sendUpstream: Send;
  /** Sends a request to `sharness`. */
  readonly sendSharness: Send;
  /** Records one line about a request `sharness` did not answer as expected. */
  readonly log: (line: string) => void;
}

/** What the proxy needs to forward requests and to send messages to `sharness` in one mode. */
export type ProxyOptions = ProxyConnections & ProxyMode;

/**
 * A proxy: answers each request with the PAP Server's own response, except a
 * client message that enforcement keeps from the PAP Server.
 */
export function reverseProxy(options: ProxyOptions): Send {
  const proxy: Proxy = {
    ...options,
    copied: new Map(),
    queues: new Map(),
  };
  return (request) => forward(proxy, request);
}

/**
 * Verifies Session JWTs with the PAP SDK: the signature, against the keys
 * that `fetch` reads from the Client Agent's own address, and that the JWT is
 * fresh and names the request's method and URL. Without `fetch`, the SDK's
 * own, which reaches public addresses only.
 */
export async function sessionVerifier(
  fetch?: typeof globalThis.fetch,
): Promise<VerifySession> {
  const { AgentIdentityClient } = await import(
    "@datalayer/personal-agent-protocol"
  );
  const { createResolvingFetch, IdentityClientResolver, verifySessionJwt } =
    await import("@datalayer/personal-agent-protocol/server");
  const identity = new AgentIdentityClient({
    fetch: fetch ?? createResolvingFetch(),
  });
  const resolver = new IdentityClientResolver(identity);
  const resolve: ResolveClient = (clientId, kid) =>
    resolver.resolve(clientId, kid === undefined ? {} : { kid });
  return async (request, url) => {
    const jwt = request.headers.get("poppy-session") ?? "";
    const audience = sessionClaims(request)?.aud;
    const authorization = request.headers.get("authorization") ?? "";
    const accessToken = /^\S+ (\S+)$/u.exec(authorization)?.[1];
    const session = await verifySessionJwt(jwt, {
      // The audience is the PAP Server's to check, so any passes here.
      issuer: typeof audience === "string" ? audience : "",
      method: request.method,
      url: url.origin + url.pathname,
      now: new Date(),
      resolve,
      // A reused JWT is the PAP Server's to refuse.
      replayCache: { markOnce: () => Promise.resolve(true) },
      ...(accessToken === undefined ? {} : { accessToken }),
    });
    const { clientId: iss, sub, agentId } = session;
    const sender: Sender =
      agentId === undefined ? { iss, sub } : { iss, sub, agent_id: agentId };
    return sender;
  };
}

/**
 * Sends `request` over HTTP/1.1 with exactly its own headers, `Host`
 * included, and resolves to the response as the server wrote it: no redirect
 * followed and no body decoded.
 */
export function sendOverHttp(request: Request): Promise<Response> {
  const { promise, resolve, reject } = Promise.withResolvers<Response>();
  const send = request.url.startsWith("https:") ? httpsRequest : httpRequest;
  const options = {
    method: request.method,
    headers: Object.fromEntries(request.headers),
  };
  const outgoing = send(request.url, options, (incoming) => {
    const status = incoming.statusCode ?? 502;
    const empty = status === 204 || status === 205 || status === 304;
    const body = empty ? null : ReadableStream.from(incoming);
    resolve(new Response(body, { status, headers: headersOf(incoming) }));
  });
  outgoing.on("error", reject);
  request.arrayBuffer().then(
    (body) => outgoing.end(Buffer.from(body)),
    (error: unknown) => outgoing.destroy(Error("No body", { cause: error })),
  );
  return promise;
}

/** What a running proxy has learned and sent. */
interface Learned {
  /** The result of each message that arrived at `sharness`, by its conversation and message ID. */
  readonly copied: Map<string, Result>;
  /** The last waiting message of each conversation that has one. */
  readonly queues: Map<string, Promise<unknown>>;
  /** The path of the tasks endpoint, once a discovery document of the PAP Server has said where it is. */
  tasksPath?: string;
}

/** A running proxy: its options and what it has learned and sent. */
type Proxy = ProxyOptions & Learned;

/**
 * Sends `request` to the PAP Server once, or keeps a client message from it
 * that enforcement does not let through, and sends `sharness` what the mode
 * calls for.
 */
async function forward(proxy: Proxy, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const base = proxy.conversationsPath.replace(/\/$/u, "");
  if (url.pathname !== base && !url.pathname.startsWith(`${base}/`)) {
    return await forwardOutside(proxy, request, url);
  }
  const body = await request.arrayBuffer();
  const route = url.pathname.slice(base.length);
  const routed = conversationRequest(request, route, body);
  const arrived = { request, url, body };
  return proxy.mode === "shadow"
    ? await shadowed(proxy, arrived, routed)
    : await enforced(proxy, arrived, routed);
}

/** A request as it arrived at the proxy, with its body read. */
interface Arrived {
  readonly request: Request;
  readonly url: URL;
  readonly body: ArrayBuffer;
}

/**
 * Forwards a request under the conversations path in shadow mode, and copies
 * the client message it carries once the PAP Server accepts it and each reply
 * in the response.
 */
async function shadowed(
  proxy: Proxy,
  arrived: Arrived,
  { conversationId, carried }: ConversationRequest,
): Promise<Response> {
  // The PAP Server verifies the Session, and the copy waits for its answer.
  const sender = namedSender(arrived.request);
  const sent =
    carried === undefined || sender === undefined
      ? undefined
      : { ...carried, sender };
  // A message to a known conversation takes its place in line before the
  // server sees it, so no reply to it can be copied first.
  const accepted = Promise.withResolvers<boolean>();
  if (sent !== undefined && conversationId !== undefined) {
    copy(proxy, conversationId, sent, accepted.promise);
  }
  const response = await proxy
    .sendUpstream(upstreamRequest(proxy, arrived, true))
    .catch(() => undefined);
  accepted.resolve(response?.ok === true);
  if (response === undefined) {
    return unreachable();
  }
  const opening = conversationId === undefined ? sent : undefined;
  return withRepliesCopied(proxy, response, conversationId, opening);
}

/**
 * Sends `sharness` the client message of a request under the conversations
 * path before the PAP Server receives the request. In `client-enforcement`
 * mode, answers a blocked message itself and copies each reply in the
 * response. In `full-enforcement` mode, tells the hook what it needs with the
 * request.
 */
async function enforced(
  proxy: Enforcer,
  arrived: Arrived,
  routed: ConversationRequest,
): Promise<Response> {
  const checked = await check(proxy, arrived, routed);
  if (checked instanceof Response) {
    return checked;
  }
  const { conversationId } = routed;
  const copies = proxy.mode === "client-enforcement";
  const feedback = checked?.feedback?.join("\n");
  if (copies && feedback !== undefined) {
    return refusal(422, "message_blocked", feedback);
  }
  // The ID a first message was checked under: the PAP Server has yet to name the conversation.
  const first =
    conversationId === undefined ? checked?.conversation : undefined;
  // The proxy reads the response to a first message, and replies where it copies them.
  const reads = copies || first !== undefined;
  const upstream = upstreamRequest(proxy, arrived, reads);
  if (!copies) {
    tellHook(upstream.headers, { conversation: first, feedback });
  }
  const response = await proxy.sendUpstream(upstream).catch(() => undefined);
  if (response === undefined) {
    return unreachable();
  }
  if (first !== undefined && response.ok && response.body !== null) {
    return await started(proxy, response, first);
  }
  return copies
    ? withRepliesCopied(proxy, response, conversationId)
    : passedBack(response);
}

/** A running proxy in one of the enforcement modes. */
type Enforcer = Proxy & Enforcing;

/**
 * Writes for the hook, in the headers of the request the PAP Server receives,
 * the ID `sharness` knows a new conversation by and the feedback of a blocked
 * message.
 */
function tellHook(headers: Headers, told: Told): void {
  if (told.conversation !== undefined) {
    headers.set(CONVERSATION_HEADER, told.conversation);
  }
  if (told.feedback !== undefined) {
    headers.set(FEEDBACK_HEADER, encodeURIComponent(told.feedback));
  }
}

/** What the proxy tells the hook about the client message of one request. */
interface Told {
  /** The ID `sharness` knows the conversation by, for a message that starts one. */
  readonly conversation?: string;
  /** The feedback of the message, when `sharness` blocked it. */
  readonly feedback?: string;
}

/**
 * The conversation that a request names in `route`, its path under the
 * conversations path, and the client message it carries. A request that
 * starts a conversation names none.
 */
function conversationRequest(
  request: Request,
  route: string,
  body: ArrayBuffer,
): ConversationRequest {
  const [segment, ...action] = route.split("/").filter((part) => part !== "");
  const named =
    segment === undefined
      ? {}
      : { conversationId: decodeURIComponent(segment) };
  const sendsMessage = segment === undefined || action.join() === "messages";
  if (request.method !== "POST" || !sendsMessage) {
    return named;
  }
  const posted = parsed(Buffer.from(body).toString());
  if (!isObject(posted) || posted.message === undefined) {
    return named;
  }
  const message = contentOf(posted.message);
  return typeof posted.id === "string" && message !== undefined
    ? { ...named, carried: { id: posted.id, message } }
    : { ...named, unread: true };
}

/** What a request under the conversations path asks for. */
interface ConversationRequest {
  /** The conversation it names. */
  readonly conversationId?: string;
  /** The client message it carries, when `sharness` takes it. */
  readonly carried?: Carried;
  /** Whether it carries a message that `sharness` does not take. */
  readonly unread?: boolean;
}

/** A client message as its request carries it: the request ID and what the message says. */
interface Carried {
  readonly id: string;
  readonly message: Content;
}

/**
 * The PAP Server's response for the client, with each reply in it copied to
 * `sharness` as it passes, after `opening`, the client message that started
 * the conversation, when given. The replies go under `conversationId`, or
 * under the ID the response names when the request named none.
 */
function withRepliesCopied(
  proxy: Proxy,
  response: Response,
  conversationId?: string,
  opening?: Message,
): Response {
  if (!response.ok || response.body === null) {
    return passedBack(response);
  }
  const type = response.headers.get("content-type") ?? "";
  const streams = type.includes("text/event-stream");
  const watcher = eventWatcher(streams, (events, named) => {
    const conversation = conversationId ?? named;
    if (conversation === undefined) {
      return;
    }
    for (const found of [opening, ...events.map(serverReply)]) {
      if (found !== undefined) {
        copy(proxy, conversation, found);
      }
    }
  });
  return passedBack(response, response.body.pipeThrough(watcher));
}

/**
 * The PAP Server's response to an allowed first message, passed on once
 * `sharness` knows the conversation by the ID the response names as well as
 * by `first`, the ID the message was checked under. When `sharness` does not
 * take the alias, the Client Agent is asked to send the request again.
 */
async function started(
  proxy: Enforcer,
  response: Response,
  first: string,
): Promise<Response> {
  const bytes = await response.arrayBuffer();
  const page = pageOf(Buffer.from(bytes).toString());
  if (page?.conversationId === undefined) {
    return passedBack(response, bytes);
  }
  if (!(await alias(proxy, page.conversationId, first))) {
    return unavailable();
  }
  if (proxy.mode === "client-enforcement") {
    for (const reply of page.events.map(serverReply)) {
      if (reply !== undefined) {
        copy(proxy, page.conversationId, reply);
      }
    }
  }
  return passedBack(response, bytes);
}

/**
 * Answers a request outside the conversations path with the PAP Server's own
 * response. In the enforcement modes a request for the text of a skill of
 * `sharness` goes there, and the PAP Server's discovery document and tasks
 * response come back with the norms skill.
 */
async function forwardOutside(
  proxy: Proxy,
  request: Request,
  url: URL,
): Promise<Response> {
  const offers = proxy.mode !== "shadow";
  const reads = offers && request.method === "GET";
  if (
    offers &&
    (reads || request.method === "HEAD") &&
    url.pathname.startsWith(SKILLS_PATH)
  ) {
    const skill = new Request(new URL(url.pathname, proxy.sharnessUrl), {
      method: request.method,
      headers: { "accept-encoding": "identity" },
      signal: AbortSignal.timeout(SKILL_TIMEOUT_MS),
    });
    return await proxy.sendSharness(skill).then(passedBack, unreachable);
  }
  const discovers = reads && url.pathname === DISCOVERY_PATH;
  const lists =
    reads && !discovers && url.pathname === (await tasksPath(proxy, url));
  const body = await request.arrayBuffer();
  // A document can be changed only in a response that is not compressed.
  const arrived = { request, url, body };
  const answered = await proxy
    .sendUpstream(upstreamRequest(proxy, arrived, discovers || lists))
    .then(passedBack, unreachable);
  if (discovers) {
    return await withTasksEndpoint(proxy, url, answered);
  }
  return lists ? await withSharnessSkills(proxy, answered) : answered;
}

/**
 * The path of the tasks endpoint: the one the PAP Server's last discovery
 * document named, or the path beside the conversations endpoint when it
 * named none. The proxy reads the document from the PAP Server, as the host
 * of `url` serves it, when it has seen none.
 */
async function tasksPath(proxy: Proxy, url: URL): Promise<string> {
  if (proxy.tasksPath === undefined) {
    const discovery = new URL(DISCOVERY_PATH, url);
    const request = new Request(discovery, { headers: { host: url.host } });
    const document = await forwardOutside(proxy, request, discovery);
    await document.body?.cancel();
  }
  return proxy.tasksPath ?? besideConversations(proxy);
}

/** The path `tasks` beside the conversations endpoint, where the proxy answers for a PAP Server with no tasks endpoint. */
function besideConversations(proxy: Proxy): string {
  const conversations = proxy.conversationsPath.replace(/\/$/u, "");
  return `${conversations.slice(0, conversations.lastIndexOf("/"))}/tasks`;
}

/**
 * A request as the PAP Server receives it. It asks for a response that is
 * not compressed when `uncompressed` is set, and tells the hook nothing.
 */
function upstreamRequest(
  proxy: Proxy,
  { request, url, body }: Arrived,
  uncompressed: boolean,
): Request {
  const headers = endToEnd(request.headers);
  if (uncompressed) {
    headers.set("accept-encoding", "identity");
  }
  // Only the proxy tells the hook anything.
  headers.delete(CONVERSATION_HEADER);
  headers.delete(FEEDBACK_HEADER);
  return new Request(new URL(url.pathname + url.search, proxy.upstream), {
    method: request.method,
    headers,
    body: body.byteLength === 0 ? null : body,
  });
}

/** `headers` without the headers of a single connection. */
function endToEnd(headers: Headers): Headers {
  const kept = new Headers(headers);
  const named = (headers.get("connection") ?? "").split(",");
  for (const name of [...HOP_BY_HOP, ...named]) {
    if (name.trim() !== "") {
      kept.delete(name.trim());
    }
  }
  return kept;
}

/** The PAP Server's response for the client, with `body` in place of its own when given. */
function passedBack(
  response: Response,
  body?: ReadableStream | ArrayBuffer,
): Response {
  return new Response(body ?? response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: endToEnd(response.headers),
  });
}

/** The answer to a request the PAP Server did not answer. */
function unreachable(): Response {
  return new Response(null, { status: 502 });
}

/**
 * The PAP Server's discovery document at `url`, naming a tasks endpoint: its
 * own, which the proxy keeps, or the one the proxy answers at. A response
 * that is not a discovery document is returned as it is.
 */
async function withTasksEndpoint(
  proxy: Proxy,
  url: URL,
  response: Response,
): Promise<Response> {
  if (!response.ok) {
    return response;
  }
  const text = await response.text();
  const unchanged = new Response(text, response);
  const own = parsed(text);
  if (!isObject(own)) {
    return unchanged;
  }
  const endpoint = isObject(own.tasks) ? own.tasks.endpoint : undefined;
  const named = typeof endpoint === "string" && URL.canParse(endpoint);
  proxy.tasksPath = named
    ? new URL(endpoint).pathname
    : besideConversations(proxy);
  if (named) {
    return unchanged;
  }
  const tasks = { endpoint: new URL(proxy.tasksPath, url).href };
  return json({ ...own, tasks }, response.headers);
}

/**
 * The PAP Server's tasks response, listing the skills of `sharness` after the
 * PAP Server's own. When the PAP Server has no tasks endpoint, the response
 * lists those skills alone. A response that is not a tasks response, and any
 * when `sharness` lists nothing, is returned as it is.
 */
async function withSharnessSkills(
  proxy: Proxy,
  response: Response,
): Promise<Response> {
  const missing = response.status === 404;
  if (!response.ok && !missing) {
    return response;
  }
  const text = await response.text();
  const own = missing ? {} : parsed(text);
  const listed = isObject(own) ? await sharnessSkills(proxy) : undefined;
  if (!isObject(own) || listed === undefined) {
    return new Response(text, response);
  }
  const index = isObject(own.skill_index) ? own.skill_index : {};
  const skills: readonly unknown[] = Array.isArray(index.skills)
    ? index.skills
    : [];
  const merged = { ...listed, ...index, skills: [...skills, ...listed.skills] };
  const headers = missing ? new Headers() : response.headers;
  return json({ ...own, skill_index: merged }, headers);
}

/** A response whose body is `body` as JSON, with `headers` except those that describe another body. */
function json(body: JsonObject, headers: Headers): Response {
  const kept = new Headers(headers);
  kept.delete("content-length");
  kept.delete("etag");
  return Response.json(body, { headers: kept });
}

/** The skill index of a tasks response. */
interface SkillIndex extends JsonObject {
  readonly skills: readonly unknown[];
}

/** The skill index `sharness` returns from `GET /pap/tasks`, or nothing when it does not answer with one. */
function sharnessSkills(proxy: Proxy): Promise<SkillIndex | undefined> {
  const request = new Request(new URL("/pap/tasks", proxy.sharnessUrl), {
    headers: { authorization: `Bearer ${proxy.apiKey}` },
    signal: AbortSignal.timeout(SKILL_TIMEOUT_MS),
  });
  return askSharness(proxy, request, "the skills it lists", (body) => {
    const tasks = parsed(body);
    const index = isObject(tasks) ? tasks.skill_index : undefined;
    if (!isObject(index) || !Array.isArray(index.skills)) {
      return undefined;
    }
    const skills: readonly unknown[] = index.skills;
    return { ...index, skills };
  });
}

/**
 * What `read` finds in the body of the response of `sharness` to `request`.
 * A request that fails, is refused or is answered with nothing to find
 * resolves to nothing and is logged in one line that ends with `subject`.
 */
async function askSharness<Found extends object | true>(
  proxy: Proxy,
  request: Request,
  subject: string,
  read: (body: string) => Found | undefined,
): Promise<Found | undefined> {
  const found = await proxy.sendSharness(request).then(
    async (response) => {
      const body = await response.text();
      const inBody = response.ok ? read(body) : undefined;
      return inBody ?? `answered ${response.status}`;
    },
    (error: unknown) =>
      `did not answer: ${error instanceof Error ? error.message : String(error)}`,
  );
  if (typeof found !== "string") {
    return found;
  }
  proxy.log(`Social Harness ${found} for ${subject}`);
  return undefined;
}

type JsonObject = Readonly<Record<string, unknown>>;

/** What a PAP message says, as `sharness` accepts it. */
type Content = { readonly text: string } | { readonly data: JsonObject };

/** One message to send `sharness`: the body of a `POST /pap/messages` request, without its conversation. */
interface Message {
  readonly id: string;
  readonly sender: Sender | "server";
  readonly message: Content;
}

/** The sender that the Session JWT of `request` names, or nothing when it names none. The signature is not verified. */
function namedSender(request: Request): Sender | undefined {
  const { iss, sub, agent_id: agentId } = sessionClaims(request) ?? {};
  if (typeof iss !== "string" || typeof sub !== "string") {
    return undefined;
  }
  return typeof agentId === "string"
    ? { iss, sub, agent_id: agentId }
    : { iss, sub };
}

/** The claims in the Session JWT of `request`, or nothing when it carries none. The signature is not verified. */
function sessionClaims(request: Request): JsonObject | undefined {
  const jwt = request.headers.get("poppy-session") ?? "";
  const payload = Buffer.from(jwt.split(".")[1] ?? "", "base64url");
  const claims = parsed(payload.toString());
  return isObject(claims) ? claims : undefined;
}

/** The reply a conversation event carries, or nothing when the event is not a message from the server that `sharness` takes. */
function serverReply(event: unknown): Message | undefined {
  const message = isObject(event) && event.type === "message" && event.message;
  if (!isObject(message) || message.role !== "company") {
    return undefined;
  }
  const content = contentOf(message);
  if (typeof message.id !== "string" || content === undefined) {
    return undefined;
  }
  return { id: message.id, sender: "server", message: content };
}

/**
 * What an agent's PAP message says: its text or its data. A message a person
 * wrote, and one with both or with neither, has nothing `sharness` takes.
 */
function contentOf(message: unknown): Content | undefined {
  if (!isObject(message)) {
    return undefined;
  }
  if (isObject(message.author) && message.author.type === "human") {
    return undefined;
  }
  const { text, data } = message;
  if (typeof text === "string") {
    return data === undefined || data === null ? { text } : undefined;
  }
  return isObject(data) ? { data } : undefined;
}

/** Receives a conversation's events as a response delivers them, with the conversation ID when the response names it. */
type CopyEvents = (events: readonly unknown[], conversationId?: string) => void;

/**
 * Passes a response body through chunk by chunk and reports the conversation
 * events in it: each event of an event stream once its frame is complete,
 * and the events page of a JSON body once the body has ended.
 */
function eventWatcher(
  streams: boolean,
  copyEvents: CopyEvents,
): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  let received = "";
  return new TransformStream({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      received += decoder.decode(chunk, { stream: true });
      if (streams) {
        const frames = received.replaceAll("\r\n", "\n").split("\n\n");
        received = frames.pop() ?? "";
        copyEvents(frames.map(frameEvent));
      }
    },
    flush() {
      const page = streams ? undefined : pageOf(received);
      if (page !== undefined) {
        copyEvents(page.events, page.conversationId);
      }
    },
  });
}

/** A page of a conversation's events, with the conversation ID when the page names it. */
interface Page {
  readonly conversationId?: string;
  readonly events: readonly unknown[];
}

/** The page of events in the JSON body `text`, or nothing when the body is no JSON object. */
function pageOf(text: string): Page | undefined {
  const page = parsed(text);
  if (!isObject(page)) {
    return undefined;
  }
  const named = page.conversation_id;
  const events: readonly unknown[] = Array.isArray(page.events)
    ? page.events
    : [];
  return typeof named === "string"
    ? { conversationId: named, events }
    : { events };
}

/**
 * The conversation event in one SSE frame. A frame with an `event` field,
 * such as `working` or `text-delta`, carries none.
 */
function frameEvent(frame: string): unknown {
  const lines = frame.split("\n");
  if (lines.some((line) => line.startsWith("event:"))) {
    return undefined;
  }
  const data = lines
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trimStart());
  return parsed(data.join("\n"));
}

/**
 * Sends `sharness` the client message of a request before the PAP Server
 * receives it. Resolves to the result, and to the Client Agent's response
 * when `sharness` does not take the message, when its Session does not
 * verify, or when `sharness` gives no result. Resolves to nothing for a
 * request with no message.
 */
async function check(
  proxy: Enforcer,
  { request, url }: Arrived,
  { conversationId, carried, unread }: ConversationRequest,
): Promise<Checked | Response | undefined> {
  if (carried === undefined) {
    return unread === true
      ? refusal(
          400,
          "invalid_request",
          "Send a request ID and an agent's message with either text or data.",
        )
      : undefined;
  }
  const sender = await proxy
    .verifySession(request, url)
    .catch((error: unknown) =>
      refusal(
        400,
        "invalid_session",
        error instanceof Error ? error.message : undefined,
      ),
    );
  if (sender instanceof Response) {
    return sender;
  }
  // A first message has no conversation ID yet. Its sender and request ID
  // make one, the same when the Client Agent sends the request again.
  const conversation =
    conversationId ??
    createHash("sha256")
      .update(JSON.stringify([sender, carried.id]))
      .digest("base64url");
  const message = { ...carried, sender };
  const result = await inLine(proxy, conversation, () =>
    send(proxy, conversation, message),
  );
  if (result === undefined) {
    return unavailable();
  }
  return result.type === "blocked"
    ? { conversation, feedback: result.feedback }
    : { conversation };
}

/** A client message with a result from `sharness`. */
interface Checked {
  /** The ID `sharness` knows the message's conversation by. */
  readonly conversation: string;
  /** The feedback, when `sharness` blocked the message. */
  readonly feedback?: readonly string[];
}

/** The proxy's own answer to a request it does not forward: a PAP error response. */
function refusal(
  status: number,
  error: string,
  description?: string,
): Response {
  return Response.json({ error, error_description: description }, { status });
}

/** The answer to a request that waited for `sharness` in vain: the Client Agent sends it again later. */
function unavailable(): Response {
  const response = refusal(503, "temporarily_unavailable");
  response.headers.set("retry-after", "1");
  return response;
}

/**
 * Sends `sharness` a copy of `message` after every message already waiting
 * for the same conversation, unless `accepted` resolves to false or the
 * message has already arrived.
 */
function copy(
  proxy: Proxy,
  conversationId: string,
  message: Message,
  accepted?: Promise<boolean>,
): void {
  inLine(proxy, conversationId, async () => {
    if ((await accepted) ?? true) {
      await send(proxy, conversationId, message);
    }
  }).catch((error: unknown) => {
    proxy.log(String(error));
  });
}

/** Runs `task` after every task already waiting for the conversation, and resolves to what it resolves to. */
function inLine<Done>(
  proxy: Proxy,
  conversationId: string,
  task: () => Promise<Done>,
): Promise<Done> {
  const earlier = proxy.queues.get(conversationId) ?? Promise.resolve();
  const done = earlier.then(task);
  const last = done.then(() => {
    if (proxy.queues.get(conversationId) === last) {
      proxy.queues.delete(conversationId);
    }
  });
  proxy.queues.set(conversationId, last);
  return done;
}

/** The result of the check of one message. */
type Result =
  | { readonly type: "allowed" }
  | { readonly type: "blocked"; readonly feedback: readonly string[] };

/**
 * Sends `sharness` one message and resolves to its result. A message that
 * has already arrived is not sent again, and has the result it had. Resolves
 * to nothing, with one line logged, when `sharness` gives no result.
 */
async function send(
  proxy: Proxy,
  conversationId: string,
  message: Message,
): Promise<Result | undefined> {
  const key = `${conversationId} ${message.id}`;
  const arrived = proxy.copied.get(key);
  if (arrived !== undefined) {
    return arrived;
  }
  const request = posted(proxy, "/pap/messages", {
    conversationId,
    ...message,
  });
  const subject = `message ${message.id} in conversation ${conversationId}`;
  const result = await askSharness(proxy, request, subject, resultOf);
  if (result === undefined) {
    return undefined;
  }
  proxy.copied.set(key, result);
  const [oldest] = proxy.copied.keys();
  if (proxy.copied.size > COPIED_LIMIT && oldest !== undefined) {
    proxy.copied.delete(oldest);
  }
  return result;
}

/**
 * Gives `sharness` the PAP Server's ID of a conversation as an alias of
 * `conversationId`, the ID its first message was sent under. Resolves to
 * whether `sharness` took it.
 */
async function alias(
  proxy: Proxy,
  serverId: string,
  conversationId: string,
): Promise<boolean> {
  const body = { conversationId, alias: serverId };
  const request = posted(proxy, "/pap/conversations", body);
  const subject = `the alias ${serverId} of conversation ${conversationId}`;
  const taken = await askSharness(proxy, request, subject, () => true);
  return taken === true;
}

/** A `POST` of `body` as JSON to `path` of `sharness`, with the key. */
function posted(proxy: Proxy, path: string, body: JsonObject): Request {
  return new Request(new URL(path, proxy.sharnessUrl), {
    method: "POST",
    headers: {
      authorization: `Bearer ${proxy.apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(COPY_TIMEOUT_MS),
  });
}

/** The result in the body of a response of `sharness` to a message, or nothing when the body holds none. */
function resultOf(body: string): Result | undefined {
  const result = parsed(body);
  if (!isObject(result)) {
    return undefined;
  }
  if (result.type === "blocked" && Array.isArray(result.feedback)) {
    const feedback: readonly unknown[] = result.feedback;
    return { type: "blocked", feedback: feedback.map(String) };
  }
  return result.type === "allowed" ? { type: "allowed" } : undefined;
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

/** Starts the proxy that the environment variables describe. */
async function main() {
  const port = Number(setting("PROXY_PORT"));
  const mode = process.env.PROXY_MODE ?? "shadow";
  if (
    mode !== "shadow" &&
    mode !== "client-enforcement" &&
    mode !== "full-enforcement"
  ) {
    console.error(
      "Set PROXY_MODE to shadow, client-enforcement or full-enforcement.",
    );
    process.exit(1);
  }
  const proxy = reverseProxy({
    ...(mode === "shadow"
      ? { mode }
      : { mode, verifySession: await sessionVerifier() }),
    upstream: setting("PROXY_UPSTREAM"),
    conversationsPath: setting("PROXY_PATH"),
    sharnessUrl: setting("SHARNESS_URL"),
    apiKey: setting("SHARNESS_PAP_API_KEY"),
    sendUpstream: sendOverHttp,
    sendSharness: fetch,
    log: console.error,
  });
  const server = createServer((incoming, outgoing) => {
    serve(proxy, incoming, outgoing).catch(() => outgoing.destroy());
  });
  server.listen(port, () => {
    console.error(`Proxy listening on port ${port} in ${mode} mode`);
  });
}

/** The value of the environment variable `name`. The process stops when it is not set. */
function setting(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    console.error(`Set ${name}. The top of proxy.ts says what it holds.`);
    process.exit(1);
  }
  return value;
}

/** Answers one HTTP request with what `proxy` returns for it, writing the body as it arrives. */
async function serve(
  proxy: Send,
  incoming: IncomingMessage,
  outgoing: ServerResponse,
) {
  const hasBody = incoming.method !== "GET" && incoming.method !== "HEAD";
  // PAP clients send only HTTPS requests, to the host they name.
  const url = new URL(incoming.url ?? "/", `https://${incoming.headers.host}`);
  const request = new Request(url, {
    method: incoming.method,
    headers: headersOf(incoming),
    body: hasBody ? ReadableStream.from(incoming) : null,
    duplex: "half",
  });
  const response = await proxy(request);
  outgoing.setHeaders(response.headers);
  outgoing.writeHead(response.status);
  // Headers go out now, so the client of a stream that is still quiet sees it open.
  outgoing.flushHeaders();
  const reader = response.body?.getReader();
  outgoing.on("close", () => void reader?.cancel());
  for (let part = await reader?.read(); part?.done === false; ) {
    outgoing.write(part.value);
    part = await reader?.read();
  }
  outgoing.end();
}

/** The headers of an HTTP message as it arrived. */
function headersOf(message: IncomingMessage): Headers {
  const headers = new Headers();
  for (let index = 0; index < message.rawHeaders.length; index += 2) {
    headers.append(
      message.rawHeaders[index] ?? "",
      message.rawHeaders[index + 1] ?? "",
    );
  }
  return headers;
}

if (process.argv[1] === import.meta.filename) {
  await main();
}

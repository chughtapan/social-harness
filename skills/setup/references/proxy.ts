/**
 * @file A reverse proxy that runs an existing PAP Server in shadow mode. It
 * forwards every request to the PAP Server unchanged and sends `sharness` a
 * copy of each client message and each reply with `POST /pap/messages`. It
 * adds the norms skill of `sharness` to the skills the PAP Server lists. The
 * PAP Server needs no change, and no result reaches a Client Agent.
 *
 * This is reference code: run it as it is, or adapt it to the owner's setup
 * and keep the behaviour described here.
 *
 * Run `node proxy.ts` with Node 24 at the PAP Server's public address, behind
 * TLS termination, and move the PAP Server to an address only the proxy
 * reaches. The proxy reads these environment variables once, when it starts.
 *
 * - `PROXY_UPSTREAM` is the PAP Server's new address, such as
 *   `http://127.0.0.1:8080`.
 * - `PROXY_PORT` is the port the proxy listens on.
 * - `PROXY_PATH` is the path of the conversations endpoint, such as
 *   `/poppy/conversations`. Requests outside it are forwarded and not copied.
 * - `SHARNESS_URL` is the base URL of `sharness`, without `/pap/messages`.
 * - `SHARNESS_PAP_API_KEY` is the key `sharness` expects on
 *   `POST /pap/messages` and `GET /pap/tasks`.
 *
 * The proxy keeps each request's path, query, body and `Host`, so the PAP
 * Server verifies the Session the Client Agent signed. It sends each request
 * once and never retries, because a Session is accepted once. It copies a
 * client message only after the PAP Server, which verifies the Session,
 * accepts the request.
 *
 * The proxy sees a reply when a Client Agent reads it, in the response to a
 * `POST`, in a page of events or in an event stream, and copies it then. A
 * reply that no Client Agent reads is not copied, and a reply read late is
 * copied after the client messages sent before it was read. A copy that
 * fails is logged. A reply whose copy failed is copied again the next time
 * it is read. A client message is not.
 *
 * A PAP Server with the enforcement hook, `hook.ts`, sends its own messages
 * to `sharness` and marks each response with the `Sharness-Checked` header.
 * The proxy copies nothing from a marked response or from the request it
 * answers, so no message is sent twice.
 *
 * A Client Agent discovers the norms of `sharness` through the PAP Server's
 * own discovery. The proxy adds the skills that `GET /pap/tasks` of `sharness`
 * lists to the PAP Server's tasks response, after the PAP Server's own
 * skills, and changes nothing else in it. It learns where the tasks endpoint
 * is from `tasks.endpoint` in each `poppy.json` the PAP Server returns, and
 * reads that document from the PAP Server itself when it has seen none. When
 * the PAP Server names no tasks endpoint, the proxy answers at the path
 * `tasks` beside the conversations endpoint, `/poppy/tasks` for
 * `/poppy/conversations`, with those skills alone, without verifying the
 * Session, and names that endpoint as `tasks.endpoint` in the `poppy.json` it
 * returns. It sends each `GET` under `/pap/skills/` to
 * `sharness`, which serves the skill's text there, so that path must reach
 * the proxy at the public address. When `sharness` does not answer with its
 * skills, the Client Agent receives the PAP Server's own tasks response and
 * one line is logged. A PAP Server with the hook lists the norms skill
 * itself, so the proxy changes neither document in a marked response.
 *
 * The proxy does not handle WebSocket upgrades, and it holds each request
 * body in memory.
 */

import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";

/** How many copied message IDs the proxy remembers. */
const COPIED_LIMIT = 100_000;

/** How long Social Harness has to answer one copy. */
const COPY_TIMEOUT_MS = 10_000;

/** How long Social Harness has to list its skills or to return the text of one. */
const SKILL_TIMEOUT_MS = 3000;

/** The response header of a PAP Server that sends its own messages to `sharness`. */
const CHECKED_HEADER = "sharness-checked";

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

/** What a shadow proxy needs to forward requests and to send copies. */
export interface ProxyOptions {
  /** The origin of the PAP Server. */
  readonly upstream: string;
  /** The path of the conversations endpoint. */
  readonly conversationsPath: string;
  /** The URL of Social Harness. */
  readonly sharnessUrl: string;
  /** The key for `POST /pap/messages` and `GET /pap/tasks`. */
  readonly apiKey: string;
  /** Sends a request to the PAP Server. */
  readonly sendUpstream: Send;
  /** Sends a request to Social Harness. */
  readonly sendSharness: Send;
  /** How long Social Harness has to list its skills or to return the text of one, in milliseconds. */
  readonly skillTimeoutMs: number;
  /** Records one line about a request Social Harness did not answer as expected. */
  readonly log: (line: string) => void;
}

/** A shadow proxy: answers each request with the PAP Server's own response. */
export function shadowProxy(options: ProxyOptions): Send {
  const proxy: Proxy = {
    ...options,
    copied: new Set(),
    queues: new Map(),
    discovered: {},
  };
  return (request) => forward(proxy, request);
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

/** A running shadow proxy: its options and the copies it has made or has waiting. */
interface Proxy extends ProxyOptions {
  /** The conversation and message ID of each copy that arrived. */
  readonly copied: Set<string>;
  /** The last waiting copy of each conversation that has one. */
  readonly queues: Map<string, Promise<unknown>>;
  /** What the PAP Server's last discovery document said. */
  readonly discovered: { tasksPath?: string };
}

/** Sends `request` to the PAP Server once and copies what it and the response carry. */
async function forward(proxy: Proxy, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const route = conversationRoute(proxy.conversationsPath, url.pathname);
  if (route === undefined) {
    return await forwardOutside(proxy, request, url);
  }
  const body = await request.arrayBuffer();
  // Replies can be read only from a response that is not compressed.
  const forwarded = upstreamRequest(proxy, request, body, true);
  const { conversationId } = route;
  const message = route.sendsMessage ? clientMessage(request, body) : undefined;
  // A message to a known conversation takes its place in line before the
  // server sees it, so no reply to it can be copied first.
  const accepted = Promise.withResolvers<boolean>();
  if (message !== undefined && conversationId !== undefined) {
    enqueue(proxy, conversationId, async () => {
      if (await accepted.promise) {
        await sendCopy(proxy, { conversationId, ...message });
      }
    });
  }
  const response = await proxy.sendUpstream(forwarded).catch(() => undefined);
  const copied = response?.ok === true && !response.headers.has(CHECKED_HEADER);
  accepted.resolve(copied);
  if (response === undefined) {
    return unreachable();
  }
  if (!copied || response.body === null) {
    return passedBack(response);
  }
  const copyEvents: CopyEvents = (events, named) => {
    const conversation = conversationId ?? named;
    if (conversation === undefined) {
      return;
    }
    const opening = conversationId === undefined ? message : undefined;
    const copies = [opening, ...events.map(serverReply)];
    for (const copy of copies.filter((found) => found !== undefined)) {
      enqueue(proxy, conversation, () =>
        sendCopy(proxy, { conversationId: conversation, ...copy }),
      );
    }
  };
  const type = response.headers.get("content-type") ?? "";
  const watcher = type.includes("text/event-stream")
    ? streamWatcher(copyEvents)
    : pageWatcher(copyEvents);
  return passedBack(response, response.body.pipeThrough(watcher));
}

/**
 * Answers a request outside the conversations path. A request for the text
 * of a skill of `sharness` goes there. Any other goes to the PAP Server once,
 * and its discovery document and tasks response come back with the norms
 * skill.
 */
async function forwardOutside(
  proxy: Proxy,
  request: Request,
  url: URL,
): Promise<Response> {
  const fetches = request.method === "GET" || request.method === "HEAD";
  if (fetches && url.pathname.startsWith(SKILLS_PATH)) {
    return await skillText(proxy, request.method, url.pathname);
  }
  const reads = request.method === "GET";
  const discovers = reads && url.pathname === DISCOVERY_PATH;
  const lists =
    reads && !discovers && url.pathname === (await tasksPath(proxy, url.host));
  const body = await request.arrayBuffer();
  // Skills can be added only to a response that is not compressed.
  const forwarded = upstreamRequest(proxy, request, body, discovers || lists);
  const answered = await proxy
    .sendUpstream(forwarded)
    .then(passedBack, unreachable);
  if (discovers) {
    return await withTasksEndpoint(proxy, url, answered);
  }
  return lists ? await withSharnessSkills(proxy, answered) : answered;
}

/**
 * The path of the tasks endpoint: the one the PAP Server's last discovery
 * document named, or the path beside the conversations endpoint when it
 * named none. The proxy reads the document from the PAP Server, as `host`
 * serves it, when it has seen none.
 */
async function tasksPath(proxy: Proxy, host: string): Promise<string> {
  if (proxy.discovered.tasksPath !== undefined) {
    return proxy.discovered.tasksPath;
  }
  const request = new Request(new URL(DISCOVERY_PATH, proxy.upstream), {
    headers: { host, "accept-encoding": "identity" },
  });
  const document = await proxy.sendUpstream(request).then(
    async (response) => (response.ok ? parsed(await response.text()) : null),
    () => null,
  );
  const beside = besideConversations(proxy);
  if (!isObject(document)) {
    return beside;
  }
  proxy.discovered.tasksPath = namedTasksPath(document) ?? beside;
  return proxy.discovered.tasksPath;
}

/** The path of the tasks endpoint a discovery document names, or nothing when it names none. */
function namedTasksPath(document: JsonObject): string | undefined {
  const endpoint = isObject(document.tasks) ? document.tasks.endpoint : null;
  return typeof endpoint === "string" && URL.canParse(endpoint)
    ? new URL(endpoint).pathname
    : undefined;
}

/** The path `tasks` beside the conversations endpoint, where the proxy answers for a PAP Server with no tasks endpoint. */
function besideConversations(proxy: Proxy): string {
  const conversations = proxy.conversationsPath.replace(/\/$/u, "");
  return `${conversations.slice(0, conversations.lastIndexOf("/"))}/tasks`;
}

/**
 * `request` as the PAP Server receives it, with `body`. It asks for a
 * response that is not compressed when `uncompressed` is set.
 */
function upstreamRequest(
  proxy: Proxy,
  request: Request,
  body: ArrayBuffer,
  uncompressed: boolean,
): Request {
  const url = new URL(request.url);
  const headers = endToEnd(request.headers);
  if (uncompressed) {
    headers.set("accept-encoding", "identity");
  }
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

/** What a request under the conversations path addresses. */
interface ConversationRoute {
  /** The conversation the path names. A request that starts one names none. */
  readonly conversationId?: string;
  /** Whether a `POST` to the path starts or continues a conversation. */
  readonly sendsMessage: boolean;
}

/** The route of `pathname`, or nothing when it is outside `conversationsPath`. */
function conversationRoute(
  conversationsPath: string,
  pathname: string,
): ConversationRoute | undefined {
  const base = conversationsPath.replace(/\/$/u, "");
  if (pathname !== base && !pathname.startsWith(`${base}/`)) {
    return undefined;
  }
  const rest = pathname.slice(base.length).split("/");
  const [conversationId, action, ...more] = rest.filter(
    (segment) => segment !== "",
  );
  if (conversationId === undefined) {
    return { sendsMessage: true };
  }
  const sendsMessage = action === "messages" && more.length === 0;
  return { conversationId: decodeURIComponent(conversationId), sendsMessage };
}

/** The PAP Server's response for the client, with `body` in place of its own when given. */
function passedBack(response: Response, body?: ReadableStream): Response {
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

/** The response of `sharness` to a request for the text of the skill at `pathname`. */
function skillText(
  proxy: Proxy,
  method: string,
  pathname: string,
): Promise<Response> {
  const request = new Request(new URL(pathname, proxy.sharnessUrl), {
    method,
    headers: { "accept-encoding": "identity" },
    signal: AbortSignal.timeout(proxy.skillTimeoutMs),
  });
  return proxy.sendSharness(request).then(passedBack, unreachable);
}

/**
 * The PAP Server's discovery document at `url`, naming a tasks endpoint: its
 * own, which the proxy keeps, or the one the proxy answers at. A response the
 * hook marked, and one that is not a discovery document, is returned as it is.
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
  const named = namedTasksPath(own);
  proxy.discovered.tasksPath = named ?? besideConversations(proxy);
  if (named !== undefined || response.headers.has(CHECKED_HEADER)) {
    return unchanged;
  }
  const endpoint = new URL(proxy.discovered.tasksPath, url).href;
  return json({ ...own, tasks: { endpoint } }, response.headers);
}

/**
 * The PAP Server's tasks response, listing the skills of `sharness` after the
 * PAP Server's own. When the PAP Server has no tasks endpoint, the response
 * lists those skills alone. A response the hook marked, one that is not a
 * tasks response, and any when `sharness` lists nothing, is returned as it is.
 */
async function withSharnessSkills(
  proxy: Proxy,
  response: Response,
): Promise<Response> {
  const missing = response.status === 404;
  if (response.headers.has(CHECKED_HEADER) || !(response.ok || missing)) {
    return response;
  }
  const text = await response.text();
  const unchanged = new Response(text, response);
  const own = missing ? {} : parsed(text);
  const listed = isObject(own) ? await sharnessSkills(proxy) : undefined;
  if (!isObject(own) || listed === undefined) {
    return unchanged;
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

/**
 * The skill index `sharness` returns from `GET /pap/tasks`, or nothing when
 * it does not answer with one, which is logged in one line.
 */
async function sharnessSkills(proxy: Proxy): Promise<SkillIndex | undefined> {
  const request = new Request(new URL("/pap/tasks", proxy.sharnessUrl), {
    headers: { authorization: `Bearer ${proxy.apiKey}` },
    signal: AbortSignal.timeout(proxy.skillTimeoutMs),
  });
  const listed = await proxy.sendSharness(request).then(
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
  proxy.log(`Social Harness ${listed} for the skills it lists`);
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

/** The body of one `POST /pap/messages` request. */
interface Copy {
  readonly conversationId: string;
  readonly id: string;
  /** For a client message, the `iss`, `sub` and `agent_id` of its Session JWT. */
  readonly sender: Readonly<Record<string, string>> | "server";
  readonly message: Content;
}

/** A message read from a request or an event, before its conversation is known. */
type Message = Omit<Copy, "conversationId">;

/** The message a `POST` carries and who sent it, or nothing when the request has no message to copy. */
function clientMessage(
  request: Request,
  body: ArrayBuffer,
): Message | undefined {
  if (request.method !== "POST") {
    return undefined;
  }
  const sender = sessionSender(request.headers.get("poppy-session") ?? "");
  const posted = parsed(new TextDecoder().decode(body));
  if (sender === undefined || !isObject(posted)) {
    return undefined;
  }
  const message = contentOf(posted.message);
  if (typeof posted.id !== "string" || message === undefined) {
    return undefined;
  }
  return { id: posted.id, sender, message };
}

/** The sender a Session JWT names. The signature is the PAP Server's to verify. */
function sessionSender(sessionJwt: string): Copy["sender"] | undefined {
  const payload = sessionJwt.split(".")[1] ?? "";
  const claims = parsed(Buffer.from(payload, "base64url").toString());
  if (!isObject(claims)) {
    return undefined;
  }
  const { iss, sub, agent_id: agentId } = claims;
  if (typeof iss !== "string" || typeof sub !== "string") {
    return undefined;
  }
  return typeof agentId === "string"
    ? { iss, sub, agent_id: agentId }
    : { iss, sub };
}

/** The reply a conversation event carries, or nothing when the event is not a message from the server. */
function serverReply(event: unknown): Message | undefined {
  if (!isObject(event) || event.type !== "message") {
    return undefined;
  }
  const { message } = event;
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
 * The text of a PAP message, or its data when it has no text. A message a
 * person wrote has none to copy, because Social Harness takes agents' messages.
 */
function contentOf(message: unknown): Content | undefined {
  if (!isObject(message)) {
    return undefined;
  }
  if (isObject(message.author) && message.author.type === "human") {
    return undefined;
  }
  if (typeof message.text === "string") {
    return { text: message.text };
  }
  return isObject(message.data) ? { data: message.data } : undefined;
}

/** What a PAP message says, as Social Harness accepts it. */
type Content = { readonly text: string } | { readonly data: JsonObject };

type JsonObject = Readonly<Record<string, unknown>>;

/** Receives a conversation's events as a response delivers them, with the conversation ID when the response names it. */
type CopyEvents = (events: readonly unknown[], conversationId?: string) => void;

/** Passes an event stream through chunk by chunk and reports each event once its frame is complete. */
function streamWatcher(
  copyEvents: CopyEvents,
): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  let received = "";
  return new TransformStream({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      received += decoder.decode(chunk, { stream: true });
      const frames = received.replaceAll("\r\n", "\n").split("\n\n");
      received = frames.pop() ?? "";
      copyEvents(frames.map(frameEvent));
    },
  });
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

/** Passes a JSON response through unchanged and reports the events page in it once it has ended. */
function pageWatcher(
  copyEvents: CopyEvents,
): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  let received = "";
  return new TransformStream({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      received += decoder.decode(chunk, { stream: true });
    },
    flush() {
      const page = parsed(received);
      if (!isObject(page)) {
        return;
      }
      const named = page.conversation_id;
      const events: readonly unknown[] = Array.isArray(page.events)
        ? page.events
        : [];
      copyEvents(events, typeof named === "string" ? named : undefined);
    },
  });
}

/** Runs `task` after every task already waiting for the same conversation. */
function enqueue(
  proxy: Proxy,
  conversationId: string,
  task: () => Promise<unknown>,
): void {
  const earlier = proxy.queues.get(conversationId) ?? Promise.resolve();
  const last = earlier.then(task).then(() => {
    if (proxy.queues.get(conversationId) === last) {
      proxy.queues.delete(conversationId);
    }
  });
  proxy.queues.set(conversationId, last);
}

/** Sends `sharness` one copy, unless one already arrived, and logs a failure in one line. */
async function sendCopy(proxy: Proxy, copy: Copy) {
  const key = `${copy.conversationId} ${copy.id}`;
  if (proxy.copied.has(key)) {
    return;
  }
  const request = new Request(new URL("/pap/messages", proxy.sharnessUrl), {
    method: "POST",
    headers: {
      authorization: `Bearer ${proxy.apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(copy),
    signal: AbortSignal.timeout(COPY_TIMEOUT_MS),
  });
  const failure = await proxy.sendSharness(request).then(
    async (response) => {
      await response.body?.cancel();
      return response.ok ? undefined : `answered ${response.status}`;
    },
    (error: unknown) =>
      `did not answer: ${error instanceof Error ? error.message : String(error)}`,
  );
  if (failure !== undefined) {
    proxy.log(
      `Social Harness ${failure} for message ${copy.id} in conversation ${copy.conversationId}`,
    );
    return;
  }
  proxy.copied.add(key);
  if (proxy.copied.size > COPIED_LIMIT) {
    const [oldest] = proxy.copied;
    proxy.copied.delete(oldest ?? key);
  }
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
function main(): void {
  const port = Number(setting("PROXY_PORT"));
  const proxy = shadowProxy({
    upstream: setting("PROXY_UPSTREAM"),
    conversationsPath: setting("PROXY_PATH"),
    sharnessUrl: setting("SHARNESS_URL"),
    apiKey: setting("SHARNESS_PAP_API_KEY"),
    sendUpstream: sendOverHttp,
    sendSharness: (request) => fetch(request),
    skillTimeoutMs: SKILL_TIMEOUT_MS,
    log: console.error,
  });
  const server = createServer((incoming, outgoing) => {
    serve(proxy, incoming, outgoing).catch(() => outgoing.destroy());
  });
  server.listen(port, () => {
    console.error(`Shadow proxy listening on port ${port}`);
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
  main();
}

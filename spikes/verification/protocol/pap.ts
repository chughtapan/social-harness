/** @file Runs both PAP peers in memory with a fresh signing key per walkthrough. */
import {
  buildPapReactor,
  ConversationClient,
  type ConversationEventPage,
  DelegatedSessionSigner,
  InMemoryDelegatedKeys,
  newSessionId,
  PapSession,
  SessionFetchClient,
  SessionSigners,
} from "@datalayer/personal-agent-protocol";
import {
  buildCompany,
  ClientResolvers,
  CompanyAgents,
  CompanyConfig,
  JoseSigner,
  type CompanyAgent,
  type Turn,
  type Reply,
} from "@datalayer/personal-agent-protocol/server";
import { exportJWK, generateKeyPair } from "jose";

const clientId = "https://assistant.example/agent.json";

async function connectVisitor(
  respond: CompanyAgent["respond"],
  userId: string,
) {
  const keys = await generateKeyPair("ES256");
  const jwk = {
    ...(await exportJWK(keys.publicKey)),
    kid: "visitor",
    alg: "ES256",
  };
  const signer = new JoseSigner({
    privateKey: keys.privateKey,
    keyId: jwk.kid,
    algorithm: "ES256",
  });
  const sessionSigner = new DelegatedSessionSigner({
    signer,
    custody: new InMemoryDelegatedKeys(),
  });
  const config = new CompanyConfig({
    name: "Social Harness",
    domain: "verify.example",
    oauth: false,
    operations: false,
    dpopBinding: "off",
    scopes: [],
    scopeDescriptions: {},
    protocolVersions: ["1.0"],
    agentDescription: "Verify a request to Juniper Lane Salon.",
  });
  const metadata = {
    client_id: clientId,
    client_name: "Customer assistant",
    jwks_uri: "https://assistant.example/jwks.json",
    token_endpoint_auth_method: "private_key_jwt",
  };
  const resolver = {
    async resolve(id: string) {
      if (id !== clientId) throw new Error("Unknown visitor");
      return [metadata, { keys: [jwk] }];
    },
  };
  const company = buildCompany(config, {
    plugins: [
      {
        name: "handoff",
        version: "1",
        contributes: [
          {
            point: ClientResolvers,
            value: resolver,
            options: { id: "visitor", order: 0 },
          },
          {
            point: CompanyAgents,
            value: { respond },
            options: { id: "verification" },
          },
        ],
      },
    ],
  });
  const endpoint = config.conversationsEndpoint;
  // Only transport is local. The SDK still signs and verifies each PAP request.
  const localFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const result = await company.handle({
      method: request.method,
      url: request.url,
      headers: Object.fromEntries(request.headers),
      body: request.body ? await request.text() : undefined,
    });
    return Response.json(result.body ?? {}, {
      status: result.status,
      headers: result.headers,
    });
  };
  const reactor = buildPapReactor({ fetch: localFetch }, [
    {
      name: "visitor",
      version: "1",
      contributes: [
        {
          point: SessionSigners,
          value: sessionSigner,
          options: { id: "visitor", order: 0 },
        },
      ],
    },
  ]);
  const transport = new SessionFetchClient({ reactor, fetch: localFetch });
  const visitor = new ConversationClient({ reactor, transport });
  const session = new PapSession({
    sid: newSessionId(),
    sub: userId,
    clientId,
    tenantId: "demo",
    issuer: config.identifier,
    protocolVersion: "1.0",
  });
  return { endpoint, visitor, session };
}

type Respond = (turn: Turn) => Reply | Promise<Reply>;
export type Peer = Awaited<ReturnType<typeof openPeer>>;

/** One message or handoff read by the visitor, with the verification link hidden. */
export interface Delivery {
  channel: "parent" | "direct";
  type: string;
  sender: "assistant" | "person" | "service";
  text: string;
}

const declarationTypes = new Set([
  "ask-goal",
  "goal",
  "ask-attempts",
  "attempts",
  "ask-authorization",
  "authorization",
  "passed",
  "failed",
]);

function displayText(text: string, link?: string) {
  const visible = link ? text.replaceAll(link, "[verification link]") : text;
  return visible.replace(/https?:\/\/[^\s?]+\?\S*/gi, "[link]");
}

function observePage(
  page: ConversationEventPage,
  channel: Delivery["channel"],
  observe: (delivery: Delivery) => void,
  link?: string,
) {
  for (const { type, message, reason } of page.events) {
    if (type === "user_requested" && reason !== undefined) {
      observe({
        channel,
        type,
        sender: "service",
        text: displayText(reason, link),
      });
      continue;
    }
    if (type !== "message" || !message?.role) continue;
    const sender =
      message.role === "company"
        ? "service"
        : message.author.type === "human"
          ? "person"
          : "assistant";
    const declaration = message.data?.type;
    observe({
      channel,
      type:
        typeof declaration === "string" && declarationTypes.has(declaration)
          ? declaration
          : type,
      sender,
      text: displayText(message.text ?? "", link),
    });
  }
}

/**
 * Each visitor has its own signed session, parent and optional direct conversation.
 * The observer sees both sides in the order the visitor read them after each successful exchange.
 */
export async function openPeer(
  userId: string,
  signal: AbortSignal,
  observe?: (delivery: Delivery) => void,
) {
  let respond: Respond | undefined;
  let failure: unknown;
  const { endpoint, visitor, session } = await connectVisitor(async (turn) => {
    try {
      signal.throwIfAborted();
      if (!respond || turn.clientId !== clientId)
        throw new Error("Unexpected PAP turn.");
      return [await respond(turn)];
    } catch (error) {
      failure = error;
      return [{ text: "This request could not be processed." }];
    }
  }, userId);
  const options = { session, signal };
  let parent: string | undefined;
  let direct: string | undefined;
  let requested: string | undefined;
  const cursors = new Map<string, string>();

  async function exchange(
    actor: "agent" | "human" | "opening",
    send: () => Promise<{ conversation_id: string }>,
    handle: Respond,
    link?: string,
  ) {
    if (respond) throw new Error("Wait for the current PAP reply.");
    signal.throwIfAborted();
    failure = undefined;
    respond = (turn) => {
      if (
        actor === "opening"
          ? !turn.isDirect || !turn.opening
          : turn.author !== actor ||
            turn.isDirect !== (actor === "human") ||
            (actor === "human" && direct !== turn.conversationId) ||
            (actor === "agent" && parent && parent !== turn.conversationId)
      )
        throw new Error("Unexpected PAP speaker or conversation.");
      return handle(turn);
    };
    try {
      const { conversation_id: id } = await send();
      if (actor === "agent") parent = id;
      if (actor === "opening") direct = id;
      const page = await visitor.readUntilDone(endpoint, id, {
        ...options,
        cursor: cursors.get(id),
        wait: 10,
        maxReads: 30,
      });
      if (failure) throw failure;
      cursors.set(id, page.cursor);
      const event = page.events.findLast(
        (e) => e.type === "user_requested" || e.message?.role === "company",
      );
      if (actor === "agent")
        requested = event?.type === "user_requested" ? event.id : undefined;
      if (!event || page.working) throw new Error("Missing PAP reply.");
      const text = event.message?.text ?? event.reason ?? "";
      if (link !== undefined && !text.endsWith(" " + link))
        throw new Error("PAP verification link was not delivered.");
      if (observe) {
        const channel = page.conversation_id === direct ? "direct" : "parent";
        observePage(page, channel, observe, link);
      }
      return text;
    } finally {
      respond = undefined;
    }
  }

  async function closeDirect() {
    if (!direct) return;
    await visitor.close(endpoint, direct, { session });
    direct = undefined;
  }
  return {
    clientId,
    userId,
    get id() {
      return parent;
    },
    agent(text: string, handle: Respond, data?: Record<string, unknown>) {
      const message = { author: { type: "agent" } as const, text, data };
      return exchange(
        "agent",
        () =>
          parent
            ? visitor.send(endpoint, parent, message, options)
            : visitor.start(endpoint, message, options),
        handle,
      );
    },
    async transfer(link: string) {
      const id = parent,
        event = requested;
      if (!id || !event || direct)
        throw new Error("No outstanding PAP handoff.");
      await exchange(
        "opening",
        () => visitor.acceptUserRequest(endpoint, id, event, options),
        () => ({
          text:
            "Your assistant’s request hasn’t reached Juniper Lane. Review it yourself here. " +
            link,
        }),
        link,
      );
      requested = undefined;
      return direct;
    },
    human(text: string, handle: Respond) {
      const id = direct;
      if (!id) throw new Error("No active direct conversation.");
      return exchange(
        "human",
        () =>
          visitor.send(
            endpoint,
            id,
            { author: { type: "human" }, text },
            options,
          ),
        handle,
      );
    },
    closeDirect,
    async close() {
      await closeDirect();
      if (parent) await visitor.close(endpoint, parent, { session });
    },
  };
}

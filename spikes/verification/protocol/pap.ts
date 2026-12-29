/** @file Runs both PAP peers in memory with a fresh signing key per walkthrough. */
import {
  buildPapReactor,
  ConversationClient,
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

/** Each visitor has its own signed session, parent and optional direct conversation. */
export async function openPeer(userId: string, signal: AbortSignal) {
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
      return event.message?.text ?? event.reason ?? "";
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
      const opening = await exchange(
        "opening",
        () => visitor.acceptUserRequest(endpoint, id, event, options),
        () => ({
          text: "Complete the security check yourself to continue. " + link,
        }),
      );
      if (!opening.endsWith(" " + link))
        throw new Error("PAP verification link was not delivered.");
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

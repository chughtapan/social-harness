/**
 * @file The server's operations: sending a message, reading an inbox,
 * listing and reading conversations, and asking a client to sign in to an
 * account. A conversation is between the server agent and one client, and
 * its conversation id identifies it.
 */

import {
  Cache,
  Clock,
  Data,
  Duration,
  Effect,
  Option,
  PubSub,
  Queue,
  type Redacted,
} from "effect";
import { isDeepStrictEqual } from "node:util";
import {
  type Account,
  openDatabase,
  type openEvents,
  type SignIn,
  type StoredMessage,
} from "./database.js";
import {
  checkedMessages,
  type ConversationEvent,
  type ConversationMessageEvent,
  type FirewallEvent,
  isClosure,
  PAGE_SIZE,
  type ReadEventsParams,
  visibleTo,
} from "./events.js";
import { firewall, type Firewall, type FirewallRule } from "./firewall.js";
import {
  type AgentCard,
  type AgentName,
  type ConversationId,
  type Message,
  type MsgId,
  newConversationId,
  type Participant,
  TextMessage,
} from "./messages.js";
import {
  applyAllowed,
  type Instance,
  messageNorm,
  type Norm,
  type Role,
} from "./norms.js";

/**
 * The longest a read may wait for something new. Clients and proxies commonly
 * give up on a request after about a minute, so this stays below that.
 */
export const MAXIMUM_WAIT_SECONDS = 50;

/**
 * A failed operation. `message` is the text shown to the agent's model.
 * `reason` and the optional fields are for the host, the program that
 * connects the agent to this server.
 */
export interface Failure {
  readonly reason: string;
  readonly message: string;
  readonly conversationId?: string;
  readonly checkId?: string;
  readonly feedback?: readonly string[];
  readonly scopes?: readonly string[];
}

interface SendAllowedResult {
  readonly type: "allowed";
  readonly conversationId: ConversationId;
}

interface SendBlockedResult {
  readonly type: "blocked";
  readonly conversationId: ConversationId;
  readonly feedback: readonly string[];
}

interface SendUnavailableResult {
  readonly type: "unavailable";
}

type SendResult = SendAllowedResult | SendBlockedResult | SendUnavailableResult;

interface Conversation {
  readonly client?: AgentCard;
  readonly closed: boolean;
  readonly active: ReadonlyMap<string, Instance>;
  readonly cursor?: string;
}

class ConversationError extends Data.TaggedError("ConversationError")<{
  readonly type: "unknown_conversation" | "closed";
}> {}

type Store = Effect.Effect.Success<ReturnType<typeof openEvents>>;

const emptyConversation: Conversation = { closed: false, active: new Map() };

/** Conversation operations shared by the adapters. */
export type Conversations = Effect.Effect.Success<
  ReturnType<typeof openConversations>
>;

/** The shared conversation operations used by both adapters. */
export const openConversations = Effect.fn("openConversations")(function* (
  store: Store,
  published?: readonly Norm[],
  rules: readonly FirewallRule[] = [],
) {
  const norms = new Map<string, Norm>(
    (published ?? messageNorm.published).map((norm) => [norm.name, norm]),
  );
  const policy = firewall(rules);
  const cache = yield* Cache.make<ConversationId, Conversation>({
    capacity: 1000,
    timeToLive: Duration.infinity,
    lookup: () => Effect.succeed(emptyConversation),
  });
  const load = conversationReader(store, norms, cache);
  const externalChecks = rules.length > 0;
  const locks = new Map<ConversationId, ConversationLock>();
  const accept = Effect.fn("accept")(
    function* (
      conversationId: ConversationId,
      message: Message,
      canStart: boolean,
    ) {
      const state = yield* load(conversationId);
      const client = state.client ?? (canStart ? message.sender : undefined);
      if (
        !client ||
        client === "server" ||
        !participant(message.sender, client)
      ) {
        return yield* new ConversationError({ type: "unknown_conversation" });
      }
      if (state.closed) {
        return yield* new ConversationError({ type: "closed" });
      }
      const instance = instanceOf(norms, state.active, message);
      const sent: ConversationMessageEvent = {
        type: "message",
        conversationId,
        timestamp: yield* Clock.currentTimeMillis,
        message,
      };
      const result =
        instance === undefined
          ? ({ type: "blocked", feedback: ["Use a published norm."] } as const)
          : yield* policy
              .check(message, {
                conversationId,
                client,
                instance,
                activeInstances: [...state.active.values()],
              })
              .pipe(
                Effect.catchAll(() =>
                  Effect.succeed({ type: "unavailable" } as const),
                ),
              );
      if (result.type === "unavailable") {
        return result;
      }
      const decision: FirewallEvent = {
        ...result,
        conversationId,
        timestamp: yield* Clock.currentTimeMillis,
        msgId: message.id,
      };
      const append = store.append([sent, decision]);
      yield* externalChecks
        ? store.withConversation(conversationId, append, state.cursor)
        : append;
      return { ...result, conversationId } satisfies SendResult;
    },
    (operation, id) => {
      if (!externalChecks) {
        return store.withConversation(id, operation);
      }
      // Serialize here while the provider runs. Retry once if a different server wrote first.
      const attempt = operation.pipe(
        Effect.retry({
          times: 1,
          while: (error) => error._tag === "ConversationChanged",
        }),
        Effect.catchTag("ConversationChanged", () =>
          Effect.succeed({ type: "unavailable" } as const),
        ),
      );
      return Effect.scoped(
        Effect.zipRight(lockConversation(locks, id), attempt),
      );
    },
  );
  /**
   * A Client Agent omits `conversationId` to start a conversation.
   * A blocked opening message still returns the conversation ID.
   * If the check is unavailable, the sender can retry.
   */
  const send = Effect.fn("send")(function* (
    message: Message,
    conversationId?: ConversationId,
  ) {
    return yield* accept(
      conversationId ?? (yield* newConversationId),
      message,
      conversationId === undefined,
    );
  });
  // An existing PAP server assigns its own conversation IDs.
  const submit = (id: ConversationId, message: Message) =>
    accept(id, message, true).pipe(
      Effect.catchTag("ConversationError", ({ type }) =>
        Effect.succeed({ type }),
      ),
    );
  return {
    send,
    submit,
    close: conversationCloser(store, load),
    readEvents: eventReader(store),
  };
});

function conversationCloser(
  store: Store,
  load: ReturnType<typeof conversationReader>,
) {
  return Effect.fn("close")(
    function* (conversationId: ConversationId, reader: Participant) {
      const { client, closed } = yield* load(conversationId);
      if (!client || !participant(reader, client)) {
        return yield* new ConversationError({ type: "unknown_conversation" });
      }
      if (!closed) {
        const event: ConversationEvent = {
          type: "state",
          closed: true,
          conversationId,
          timestamp: yield* Clock.currentTimeMillis,
        };
        yield* store.append([event]);
      }
    },
    (operation, conversationId) =>
      store.withConversation(conversationId, operation),
  );
}

function participant(reader: Participant, client: AgentCard) {
  return reader === "server" || isDeepStrictEqual(client, reader);
}

/** Only committed events enter the cache. */
function conversationReader(
  store: Store,
  norms: ReadonlyMap<string, Norm>,
  cache: Cache.Cache<ConversationId, Conversation>,
) {
  return Effect.fn("loadConversation")(function* (
    conversationId: ConversationId,
  ) {
    const snapshot = Option.getOrElse(
      yield* cache.getOption(conversationId),
      () => emptyConversation,
    );
    const active = new Map(snapshot.active);
    let { cursor, client, closed } = snapshot;
    const next = checkedMessages();
    for (;;) {
      const page = yield* store.read({ conversationId, cursor });
      for (const event of page.entries) {
        if (isClosure(event)) {
          closed = true;
          active.clear();
        }
        const pair = yield* next(event);
        if (!pair) {
          continue;
        }
        const { message } = pair.sent;
        if (message.sender !== "server") {
          client ??= message.sender;
        }
        if (pair.check.type === "allowed") {
          restoreInstance(norms, active, message, pair.check.timestamp);
        }
      }
      cursor = page.cursor;
      if (!page.hasMore) {
        const state = { cursor, client, closed, active };
        if (client !== undefined) {
          yield* cache.set(conversationId, state);
        }
        return state;
      }
    }
  });
}

function restoreInstance(
  norms: ReadonlyMap<string, Norm>,
  active: Map<string, Instance>,
  message: Message,
  timestamp: number,
) {
  const instance = instanceOf(norms, active, message);
  if (instance === undefined) {
    return;
  }
  const next = applyAllowed(instance, message, timestamp);
  if (next.state === "active") {
    active.set(next.norm.name, next);
  } else {
    active.delete(next.norm.name);
  }
}

function instanceOf(
  norms: ReadonlyMap<string, Norm>,
  active: Conversation["active"],
  { fields }: Message,
): Instance | undefined {
  const norm =
    typeof fields.norm === "string" ? norms.get(fields.norm) : undefined;
  return norm && (active.get(norm.name) ?? { state: "new", norm });
}

function eventReader(store: Store) {
  /**
   * The adapter supplies the reader’s verified identity.
   * Returns only events visible to that reader.
   */
  return Effect.fn("readEvents")(function* (
    reader: Participant,
    { conversationId, cursor = "0" }: ReadEventsParams = {},
    limit: number = PAGE_SIZE,
  ) {
    const entries: Array<ConversationEvent & { readonly cursor: string }> = [];
    const through = yield* store.latest;
    if (cursor === String(through)) {
      return { entries, cursor, hasMore: false };
    }
    if (
      conversationId !== undefined &&
      reader !== "server" &&
      !isDeepStrictEqual(reader, yield* store.owner(conversationId))
    ) {
      return { entries, cursor, hasMore: false };
    }
    const client =
      reader === "server" || conversationId !== undefined ? undefined : reader;
    const visible = visibleTo(reader);
    let after = cursor;
    // A client may resume between its blocked submission and the feedback.
    for (;;) {
      const page = yield* store.scan(
        { conversationId, cursor: after },
        { through, client, includeCursor: after === cursor },
      );
      for (const row of page.entries) {
        const events = yield* visible(row.event, row.cursor);
        entries.push(...events.filter((event) => event.cursor !== cursor));
        if (entries.length > limit) {
          return fullPage(entries, limit, cursor);
        }
      }
      if (!page.hasMore) {
        return { entries, cursor: String(through), hasMore: false };
      }
      after = page.cursor;
    }
  });
}

function fullPage<T extends { readonly cursor: string }>(
  entries: readonly T[],
  limit: number,
  cursor: string,
) {
  const page = entries.slice(0, limit);
  return {
    entries: page,
    cursor: page.at(-1)?.cursor ?? cursor,
    hasMore: true,
  };
}

/** A message the firewall refused. */
type Refused = Extract<
  Effect.Effect.Success<ReturnType<Firewall["check"]>>,
  { readonly kind: "refused" }
>;

/**
 * The failure to return to the sender of a refused message.
 *
 * The server agent gets the feedback, the check id and the firewall's reason.
 * A client gets the feedback and the reason `refused`, but not the check id
 * or the firewall's reason. If the check was unavailable, a client is told
 * only that the server is unavailable.
 */
function refusalFor(sender: Role, refused: Refused): Failure {
  const { reason, checkId, feedback } = refused;
  const errors = feedback.map((text) => `Error: ${text}`).join(" ");
  if (sender === "server") {
    const said =
      reason === "unavailable" ? "Error: The check was unavailable." : errors;
    return {
      reason,
      checkId,
      feedback,
      message: `${said} Check: ${checkId}; ${reason}.`,
    };
  }
  return reason === "unavailable"
    ? { reason, message: "The server is unavailable. Try again later." }
    : { reason: "refused", feedback, message: errors };
}

/**
 * The failure for a conversation id that names no conversation of the
 * caller's. It reads the same whether the conversation does not exist or is
 * another client's, so it does not reveal which.
 */
function unknownConversation(conversationId: ConversationId): Failure {
  return {
    reason: "unknown-conversation",
    conversationId,
    message: `You have no conversation ${conversationId}. Use list_conversations to see yours.`,
  };
}

/** The failure for a send in a closed conversation. */
function conversationClosed(conversationId: ConversationId): Failure {
  return {
    reason: "conversation-closed",
    conversationId,
    message: `Conversation ${conversationId} is closed, so nothing more can be sent in it.`,
  };
}

/**
 * The failure for a request whose id its client already gave another request.
 * Nothing it asked for was done; the earlier request stands.
 */
function requestRepeated(requestId: string): Failure {
  return {
    reason: "request-repeated",
    message: `Request ${requestId} was made before, so it was not done again.`,
  };
}

/**
 * The failure for a signed-out request in a conversation that used an
 * account. `scopes` are those the account's latest signed-in request was
 * granted.
 */
function signInRequired(
  conversationId: ConversationId,
  { scopes }: Account,
): Failure {
  return {
    reason: "sign-in-required",
    conversationId,
    scopes,
    message: `Conversation ${conversationId} uses an account, so sign in to it to continue.`,
  };
}

/** The failure for asking the client of a conversation to sign in when the client has no way to. */
function cannotSignIn(conversationId: ConversationId): Failure {
  return {
    reason: "cannot-sign-in",
    conversationId,
    message: `The client of conversation ${conversationId} cannot sign in to an account: it reaches this server over MCP, or started the conversation before personal agents could sign in.`,
  };
}

/** The failure for asking again for a sign-in when no message came after the last request. */
function signInRequested(conversationId: ConversationId): Failure {
  return {
    reason: "sign-in-requested",
    conversationId,
    message: `You already asked the client of conversation ${conversationId} to sign in after its newest message. Its next message comes after it signs in, or instead.`,
  };
}

/** The failure for a read after a cursor that is not a place in its conversation. */
function unknownCursor(conversationId: ConversationId): Failure {
  return {
    reason: "unknown-cursor",
    conversationId,
    message: `The cursor is not a place in conversation ${conversationId}.`,
  };
}

/**
 * Who sends or reads, and in which conversation. A client gives its name, and
 * no conversation id when it starts a conversation. A client that can sign
 * in to an account gives its `signIn`, with the account when the request is
 * signed in. The server agent names an existing conversation.
 */
type Member =
  | {
      readonly role: "client";
      readonly client: AgentName;
      readonly conversationId?: ConversationId;
      readonly signIn?: SignIn;
    }
  | { readonly role: "server"; readonly conversationId: ConversationId };

/** A member and the existing conversation it acts in. */
type Addressed = Member & { readonly conversationId: ConversationId };

/**
 * A client's request that a send or a close stores with what it does: the
 * id the client gave the request and the digest of its path and body, so a
 * retry of it can be told from a different request with the same id.
 */
export interface Identified {
  readonly requestId: string;
  readonly digest: string;
}

/** Logs `logged`, then fails the send with `reads`, the failure the sender is given. For a client's refused send, `logged` is the fuller version the server agent would get. */
function failSend(author: AgentName, logged: Failure, reads = logged) {
  return Effect.logWarning("Send failed").pipe(
    Effect.annotateLogs({ agentName: author, reason: logged.message }),
    Effect.andThen(Effect.fail(reads)),
  );
}

/**
 * Opens the server on the database at `url`. It stays open until the scope
 * closes. `name` is the server agent's name, and `firewall` checks every
 * message before it is stored.
 *
 * Reads are paged by place: a message's place is its position in the order
 * messages were stored. A read returns the messages after the place `after`,
 * the place `next` to continue from, and `more`, which says whether more
 * messages follow.
 */
export const openServer = Effect.fn("openServer")(function* (
  url: Redacted.Redacted,
  name: AgentName,
  firewall: Firewall,
) {
  const stored = yield* openDatabase(url, name);
  /** The lock of each conversation a send holds or waits for, keyed by conversation id. */
  const conversationLocks = new Map<ConversationId, ConversationLock>();
  /**
   * Receives an agent's name each time a new message is stored for that
   * agent, a client's when its conversation closes or a sign-in is asked of
   * it, and the server agent's when a conversation's account changes.
   */
  const readable = yield* PubSub.unbounded<AgentName>();
  /** The database, where a change of a conversation's account wakes the server agent's waiting reads. */
  const database: Database = {
    ...stored,
    useAccount: (...used) =>
      Effect.tap(stored.useAccount(...used), (outcome) =>
        outcome === "changed" ? PubSub.publish(readable, name) : Effect.void,
      ),
  };
  const opened: Opened = { database, conversationLocks, readable };

  /**
   * Sends one message as `member`, in the conversation it names, or in a new
   * one when a client names none. Returns the message's id and its
   * conversation's. With `repliesToNewest`, the message replies to the
   * conversation's newest message as it stands when the send holds the
   * conversation's lock.
   *
   * `request`, when given, is stored with the message. A request whose id
   * its client already used fails with `request-repeated` and sends nothing,
   * whether the earlier request finished before this one took the lock or
   * while it was being checked.
   *
   * The firewall's check depends on the conversation's earlier messages, so
   * the conversation's lock is held from reading them until the new message
   * is stored. The lock blocks other sends in the same conversation. It does
   * not block reads or other conversations, and no database transaction is
   * held open during the check. A refused message is not stored, so a
   * refused first message starts no conversation.
   */
  const send = Effect.fn("send")(function* (
    member: Member,
    sent: {
      readonly text: string;
      readonly replyToMsgId?: MsgId;
      readonly repliesToNewest?: true;
    },
    request?: Identified,
  ) {
    const conversationId = member.conversationId ?? (yield* newConversationId);
    yield* lockConversation(conversationLocks, conversationId);
    const earlier = yield* database.conversation(conversationId);
    const sender = member.role;
    const author = member.role === "server" ? name : member.client;
    const client = yield* admitted(database, {
      member,
      conversationId,
      earlier,
      request,
    }).pipe(
      Effect.catchAll((failure) =>
        failure.reason === "request-repeated"
          ? Effect.fail(failure)
          : failSend(author, failure),
      ),
    );
    const message = yield* TextMessage.create({
      author,
      recipient: sender === "server" ? client : name,
      conversationId,
      text: sent.text,
      replyToMsgId:
        sent.repliesToNewest === true
          ? earlier.at(-1)?.message.msgId
          : sent.replyToMsgId,
    }).pipe(Effect.catchAll((invalid) => failSend(author, invalid)));
    const decision = yield* firewall.check(sender, message, earlier);
    if (decision.kind === "refused") {
      if (decision.record !== undefined) {
        yield* database.record(decision.record);
      }
      return yield* failSend(
        author,
        refusalFor("server", decision),
        refusalFor(sender, decision),
      );
    }
    const stored = yield* database.store({
      message,
      storedAt: yield* Clock.currentTimeMillis,
      record: decision.record,
      request: request && {
        ...request,
        client,
        conversationId,
        msgId: message.msgId,
      },
      ...(member.role === "client" && earlier.length === 0
        ? { signIn: member.signIn }
        : {}),
    });
    if (!stored && request !== undefined) {
      return yield* Effect.fail(requestRepeated(request.requestId));
    }
    yield* PubSub.publish(readable, message.recipient);
    return { msgId: message.msgId, conversationId };
  }, Effect.scoped);

  const inbox = makeInbox(database, name);

  /**
   * Reads a page of `reader`'s inbox. If the page is empty and `wait` is
   * given, waits up to `wait` seconds for a message and reads again.
   *
   * It subscribes to new messages before the first read, so a message stored
   * between the read and the wait is not missed.
   */
  const receive = Effect.fn("receive")(function* (
    reader: AgentName,
    { after, wait }: { readonly after?: number; readonly wait?: number },
  ) {
    const woken = yield* PubSub.subscribe(readable);
    const page = yield* inbox(reader, { limit: PAGE_SIZE, after });
    if (wait === undefined || page.entries.length > 0) {
      return page;
    }
    yield* Queue.take(woken).pipe(
      Effect.repeat({ until: (woke) => woke === reader }),
      Effect.timeoutOption(Duration.seconds(wait)),
    );
    return yield* inbox(reader, { limit: PAGE_SIZE, after: page.next });
  }, Effect.scoped);

  return {
    /** The server agent's name. */
    name,
    send,
    close: makeClose(opened),
    requestSignIn: makeRequestSignIn(opened),
    recordRequest: makeRecordRequest(database),
    /** The request `client` identified by `requestId`, or none. */
    request: database.request,
    state: makeState(database),
    inbox,
    receive,
    conversation: makeConversation(database),
    follow: makeFollow(opened),
    conversations: makeConversations(database, name),
    records: database.records,
  };
});

/** The database an open server uses. */
type Database = Effect.Effect.Success<ReturnType<typeof openDatabase>>;

/** What an open server's operations share: its database, its conversation locks, and the hub that wakes readers waiting for an agent. */
interface Opened {
  readonly database: Database;
  readonly conversationLocks: Map<ConversationId, ConversationLock>;
  readonly readable: PubSub.PubSub<AgentName>;
}

/**
 * The client of the conversation `member` names. Fails if it is not the
 * member's: one with no stored message, or, for a client, another client's
 * or one its sign-in does not continue.
 */
function ownerOf(database: Database, member: Addressed) {
  return Effect.gen(function* () {
    const client = yield* database.clientOf(member.conversationId);
    if (
      client === undefined ||
      (member.role === "client" && client !== member.client)
    ) {
      return yield* Effect.fail(unknownConversation(member.conversationId));
    }
    if (member.role === "client" && member.signIn !== undefined) {
      yield* continued(database, { ...member, client }, member.signIn);
    }
    return client;
  }).pipe(Effect.withSpan("ownerOf"));
}

/**
 * Checks that a request of `client` with `signIn` continues the conversation
 * `conversationId`. A conversation that used an account belongs to it: a
 * request signed in to another account is refused as if the conversation
 * were not the client's, and a signed-out request fails with
 * `sign-in-required`. A request signed in to an account makes a
 * conversation that used none use it, and keeps the account's latest
 * scopes.
 */
function continued(
  database: Database,
  {
    conversationId,
    client,
  }: { readonly conversationId: ConversationId; readonly client: AgentName },
  { account }: SignIn,
) {
  return Effect.gen(function* () {
    if (account !== undefined) {
      return (yield* database.useAccount(conversationId, client, account)) ===
        "refused"
        ? yield* Effect.fail(unknownConversation(conversationId))
        : undefined;
    }
    const used = (yield* database.signInOf(conversationId))?.account;
    return used === undefined
      ? undefined
      : yield* Effect.fail(signInRequired(conversationId, used));
  });
}

/**
 * Makes the read of a page of the conversation `member` names, oldest message
 * first, with the account its client signed in to, when it has. It fails if
 * the conversation is not the member's: one with no stored message, or, for
 * a client, another client's.
 */
function makeConversation(database: Database) {
  return Effect.fn("readConversation")(function* (
    member: Addressed,
    after: number,
  ) {
    yield* ownerOf(database, member);
    const signIn = yield* database.signInOf(member.conversationId);
    return {
      ...pageOf(
        yield* database.conversation(
          member.conversationId,
          after,
          PAGE_SIZE + 1,
        ),
        PAGE_SIZE,
        after,
      ),
      ...(signIn?.account === undefined ? {} : { account: signIn.account }),
    };
  });
}

/**
 * Closes the conversation `member` names, so neither member can send in it
 * again. Closing a closed conversation changes nothing, but still stores
 * `request`. A close waits for a send in progress in the conversation. Like
 * a send, it fails with `request-repeated` when the request's client gave its
 * id to another request.
 */
function makeClose({ database, conversationLocks, readable }: Opened) {
  return Effect.fn("close")(function* (
    member: Addressed,
    request?: Identified,
  ) {
    const { conversationId } = member;
    yield* lockConversation(conversationLocks, conversationId);
    const client = yield* ownerOf(database, member);
    const closed = yield* database.close({
      conversationId,
      closedAt: yield* Clock.currentTimeMillis,
      request: request && { ...request, client, conversationId, msgId: null },
    });
    if (!closed && request !== undefined) {
      return yield* Effect.fail(requestRepeated(request.requestId));
    }
    yield* PubSub.publish(readable, client);
    return { conversationId };
  }, Effect.scoped);
}

/**
 * Makes the read of up to `limit` entries from `reader`'s inbox. The inbox
 * of the server agent, named `name`, holds the messages from every client,
 * and an entry each time a client starts using an account or the account's
 * scopes change. A client's inbox holds the server agent's messages to that
 * client. Each entry comes with its place. Without `after`, the read starts
 * after the newest entry.
 */
function makeInbox(database: Database, name: AgentName) {
  return Effect.fn("readInbox")(function* (
    reader: AgentName,
    { limit, after }: { readonly limit: number; readonly after?: number },
  ) {
    const from = after ?? (yield* database.newest);
    const placed = [
      ...(yield* database.inbox(reader, from, limit + 1)).map(
        ({ sequence, message }) => ({ sequence, entry: { message } }),
      ),
      ...(reader === name
        ? yield* database.signInsAfter(from, limit + 1)
        : []
      ).map(({ sequence, ...signIn }) => ({ sequence, entry: { signIn } })),
    ].sort((one, other) => one.sequence - other.sequence);
    const page = placed.slice(0, limit);
    return {
      entries: page,
      next: page.at(-1)?.sequence ?? from,
      more: placed.length > limit,
    };
  });
}

/**
 * Asks the client of the conversation `conversationId` to sign in to an
 * account with `scopes`, after the conversation's newest message. It holds
 * the conversation's lock, so no message is stored between reading the
 * newest message and storing the request. Fails when the client cannot sign
 * in, when the conversation is closed, and when the server agent already
 * asked after the same message.
 */
function makeRequestSignIn({ database, conversationLocks, readable }: Opened) {
  return Effect.fn("requestSignIn")(function* (
    conversationId: ConversationId,
    scopes: readonly string[],
  ) {
    yield* lockConversation(conversationLocks, conversationId);
    const client = yield* ownerOf(database, { role: "server", conversationId });
    if ((yield* database.signInOf(conversationId)) === undefined) {
      return yield* Effect.fail(cannotSignIn(conversationId));
    }
    if ((yield* database.closedAt(conversationId)) !== undefined) {
      return yield* Effect.fail(conversationClosed(conversationId));
    }
    const latest = yield* database.latestIn(conversationId);
    if (latest === undefined) {
      return yield* Effect.fail(unknownConversation(conversationId));
    }
    if (
      !(yield* database.requestSignIn({
        conversationId,
        sequence: latest.sequence,
        scopes: scopes.join(" "),
        requestedAt: yield* Clock.currentTimeMillis,
      }))
    ) {
      return yield* Effect.fail(signInRequested(conversationId));
    }
    yield* PubSub.publish(readable, client);
    return { conversationId };
  }, Effect.scoped);
}

/**
 * Stores a request that changes nothing in the conversation `member`
 * names, so that a retry of it is recognized. Fails if the conversation is
 * closed.
 */
function makeRecordRequest(database: Database) {
  return Effect.fn("recordRequest")(function* (
    member: Addressed,
    request: Identified,
  ) {
    const { conversationId } = member;
    const client = yield* ownerOf(database, member);
    if ((yield* database.closedAt(conversationId)) !== undefined) {
      return yield* Effect.fail(conversationClosed(conversationId));
    }
    if (
      !(yield* database.saveRequest({
        ...request,
        client,
        conversationId,
        msgId: null,
      }))
    ) {
      return yield* Effect.fail(requestRepeated(request.requestId));
    }
    return { conversationId };
  });
}

/**
 * Reads a page of one of `member`'s conversations as its client follows
 * it: the stored messages after the place `after`, each sent by a request
 * with the id in `requestIds` when the client identified it; the sign-ins
 * the server agent asked for after them, and after the message at `after`
 * unless `pastSignIn`; when the conversation was closed; its `latest`
 * message; and `awaitingSignIn`, which says the server agent asked for a
 * sign-in after the latest message with scopes the conversation's account
 * does not yet grant. `after` is zero or the place of a message in the
 * conversation.
 *
 * With `wait`, a read of an open conversation that finds nothing new waits
 * up to `wait` seconds for the client to have something new, and reads
 * again. It subscribes before the first read, as `receive` does.
 */
function makeFollow({ database, readable }: Opened) {
  return Effect.fn("follow")(function* (
    member: Addressed & { readonly role: "client" },
    {
      after,
      pastSignIn = false,
      wait,
    }: {
      readonly after: number;
      readonly pastSignIn?: boolean;
      readonly wait?: number;
    },
  ) {
    const { conversationId } = member;
    const woken = yield* PubSub.subscribe(readable);
    yield* ownerOf(database, member);
    if (after !== 0 && !(yield* database.isPlaceIn(conversationId, after))) {
      return yield* Effect.fail(unknownCursor(conversationId));
    }
    const read = Effect.gen(function* () {
      const stored = yield* database.conversation(
        conversationId,
        after,
        PAGE_SIZE + 1,
      );
      const page = stored.slice(0, PAGE_SIZE);
      const next = page.at(-1)?.sequence ?? after;
      const latest = yield* database.latestIn(conversationId);
      return {
        messages: page,
        requestIds: yield* database.requestIds(
          member.client,
          page.flatMap(({ sender, message }) =>
            sender === "client" ? [message.msgId] : [],
          ),
        ),
        signInRequests: yield* database.signInRequests(
          conversationId,
          pastSignIn ? after + 1 : after,
          next,
        ),
        next,
        more: stored.length > PAGE_SIZE,
        closedAt: yield* database.closedAt(conversationId),
        latest,
        awaitingSignIn: yield* awaitingSignIn(database, conversationId, latest),
      };
    });
    const first = yield* read;
    if (
      wait === undefined ||
      first.messages.length > 0 ||
      first.signInRequests.length > 0 ||
      first.closedAt !== undefined
    ) {
      return first;
    }
    yield* Queue.take(woken).pipe(
      Effect.repeat({ until: (woke) => woke === member.client }),
      Effect.timeoutOption(Duration.seconds(wait)),
    );
    return yield* read;
  }, Effect.scoped);
}

/**
 * Whether the server agent asked for a sign-in after the conversation's
 * `latest` message with scopes that its account does not grant yet. Once
 * the account grants them, the server agent owes the client a reply again.
 */
function awaitingSignIn(
  database: Database,
  conversationId: ConversationId,
  latest?: { readonly sequence: number },
) {
  return Effect.gen(function* () {
    if (latest === undefined) {
      return false;
    }
    const asked = yield* database.signInRequests(
      conversationId,
      latest.sequence,
      latest.sequence,
    );
    const granted = (yield* database.signInOf(conversationId))?.account?.scopes;
    return asked.some(({ scopes }) =>
      scopes.some((scope) => granted?.includes(scope) !== true),
    );
  });
}

/**
 * Makes the read of the state of the conversation `member` names: its
 * `latest` message, with the member that sent it, and when it was closed.
 * It fails as a read does if the conversation is not the member's.
 */
function makeState(database: Database) {
  return (member: Addressed) =>
    Effect.zipRight(
      ownerOf(database, member),
      Effect.all({
        latest: database.latestIn(member.conversationId),
        closedAt: database.closedAt(member.conversationId),
      }),
    );
}

/**
 * Makes the read of a page of the conversations `reader` is in, oldest
 * first, after the place `after`: every one for the server agent, named
 * `serverAgent`, and a client's own for a client, each with the account
 * its client signed in to, when it has. A conversation's place is that of
 * its first message.
 */
function makeConversations(database: Database, serverAgent: AgentName) {
  return (reader: AgentName, after: number) =>
    Effect.map(
      database.conversations(
        after,
        PAGE_SIZE + 1,
        reader === serverAgent ? undefined : reader,
      ),
      (listed) => {
        const page = listed.slice(0, PAGE_SIZE);
        return {
          conversations: page.map(({ conversationId, client, account }) => ({
            conversationId,
            client,
            ...(account === undefined ? {} : { account }),
          })),
          next: page.at(-1)?.sequence ?? after,
          more: listed.length > PAGE_SIZE,
        };
      },
    );
}

/** The operations of an open server. */
export type Server = Effect.Effect.Success<ReturnType<typeof openServer>>;

/** Builds a page from `stored`, which holds one message more than `limit` when more messages follow. `from` is the place the read started at. */
function pageOf(stored: readonly StoredMessage[], limit: number, from: number) {
  const page = stored.slice(0, limit);
  return {
    messages: page.map(({ message }) => message),
    next: page.at(-1)?.sequence ?? from,
    more: stored.length > limit,
  };
}

/**
 * The client of the conversation a send is in, once the send may go on to its
 * check: a client starts the conversation, or it is the member's, its
 * sign-in continues it and it is open; and the request, when there is one,
 * was not made before. The conversation's
 * lock is held, and `earlier` holds its stored messages.
 */
function admitted(
  database: Database,
  {
    member,
    conversationId,
    earlier,
    request,
  }: {
    readonly member: Member;
    readonly conversationId: ConversationId;
    readonly earlier: readonly StoredMessage[];
    readonly request?: Identified;
  },
) {
  return Effect.gen(function* () {
    const owner = earlier[0] && clientIn(earlier[0]);
    const client = member.role === "server" ? owner : member.client;
    if (
      client === undefined ||
      (member.conversationId !== undefined && owner !== client)
    ) {
      return yield* Effect.fail(unknownConversation(conversationId));
    }
    if (
      member.role === "client" &&
      member.signIn !== undefined &&
      earlier.length > 0
    ) {
      yield* continued(database, { conversationId, client }, member.signIn);
    }
    if (
      earlier.length > 0 &&
      (yield* database.closedAt(conversationId)) !== undefined
    ) {
      return yield* Effect.fail(conversationClosed(conversationId));
    }
    if (
      request !== undefined &&
      (yield* database.request(client, request.requestId)) !== undefined
    ) {
      return yield* Effect.fail(requestRepeated(request.requestId));
    }
    return client;
  });
}

/** The client of the conversation a stored message belongs to. */
function clientIn({ sender, message }: StoredMessage) {
  return sender === "client" ? message.author : message.recipient;
}

/** A conversation's lock, and how many sends hold it or wait for it. */
interface ConversationLock {
  readonly semaphore: Effect.Semaphore;
  readonly users: number;
}

/**
 * Locks a conversation until the scope closes. A lock is in `locks` only
 * while a send holds it or waits for it, so the map stays as small as the
 * sends in progress, whatever ids callers name.
 */
function lockConversation(
  locks: Map<ConversationId, ConversationLock>,
  conversationId: ConversationId,
) {
  const enter = Effect.sync(() => {
    const lock = locks.get(conversationId) ?? {
      semaphore: Effect.unsafeMakeSemaphore(1),
      users: 0,
    };
    locks.set(conversationId, { ...lock, users: lock.users + 1 });
    return lock.semaphore;
  });
  const leave = Effect.sync(() => {
    const lock = locks.get(conversationId);
    if (lock !== undefined && lock.users > 1) {
      locks.set(conversationId, { ...lock, users: lock.users - 1 });
    } else {
      locks.delete(conversationId);
    }
  });
  return Effect.acquireRelease(enter, () => leave).pipe(
    Effect.flatMap((semaphore) =>
      Effect.acquireReleaseInterruptible(semaphore.take(1), () =>
        semaphore.release(1),
      ),
    ),
    Effect.asVoid,
  );
}

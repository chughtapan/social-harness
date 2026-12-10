/**
 * @file The server's operations: sending a message, reading an inbox, and
 * listing and reading conversations. A conversation is between the server
 * agent and one client, and its conversation id identifies it.
 */

import { Duration, Effect, PubSub, Queue, type Redacted } from "effect";
import type { Firewall } from "./firewall.js";
import type { Role } from "./norms/index.js";
import { openDatabase, type StoredMessage } from "./database.js";
import {
  type AgentName,
  type ConversationId,
  Message,
  type MsgId,
  newConversationId,
} from "./messages.js";

/** The largest number of messages a read returns. */
export const PAGE_SIZE = 50;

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

/**
 * Who sends or reads, and in which conversation. A client gives its name, and
 * no conversation id when it starts a conversation. The server agent names
 * an existing conversation.
 */
type Member =
  | {
      readonly role: "client";
      readonly client: AgentName;
      readonly conversationId?: ConversationId;
    }
  | { readonly role: "server"; readonly conversationId: ConversationId };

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
  const database = yield* openDatabase(url, name);
  /** The lock of each conversation a send holds or waits for, keyed by conversation id. */
  const conversationLocks = new Map<ConversationId, ConversationLock>();
  /** Receives an agent's name each time a new message is stored for that agent. */
  const readable = yield* PubSub.unbounded<AgentName>();

  /**
   * Sends one message as `member`, in the conversation it names, or in a new
   * one when a client names none. Returns the message's id and its
   * conversation's.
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
    sent: { readonly text: string; readonly replyToMsgId?: MsgId },
  ) {
    const conversationId = member.conversationId ?? (yield* newConversationId);
    yield* lockConversation(conversationLocks, conversationId);
    const earlier = yield* database.conversation(conversationId);
    const owner = earlier[0] && clientIn(earlier[0]);
    const sender = member.role;
    const author = member.role === "server" ? name : member.client;
    const client = member.role === "server" ? owner : member.client;
    if (
      client === undefined ||
      (member.conversationId !== undefined && owner !== client)
    ) {
      return yield* failSend(author, unknownConversation(conversationId));
    }
    const message = yield* Message.create({
      author,
      recipient: sender === "server" ? client : name,
      conversationId,
      text: sent.text,
      replyToMsgId: sent.replyToMsgId,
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
    yield* database.store(message, decision.record);
    yield* PubSub.publish(readable, message.recipient);
    return { msgId: message.msgId, conversationId };
  }, Effect.scoped);

  /**
   * Reads up to `limit` messages from `reader`'s inbox. The server agent's
   * inbox holds the messages from every client. A client's inbox holds the
   * server agent's messages to that client. Without `after`, the read starts
   * after the newest message.
   */
  const inbox = Effect.fn("readInbox")(function* (
    reader: AgentName,
    { limit, after }: { readonly limit: number; readonly after?: number },
  ) {
    const from = after ?? (yield* database.newest);
    return pageOf(yield* database.inbox(reader, from, limit + 1), limit, from);
  });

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
    if (wait === undefined || page.messages.length > 0) {
      return page;
    }
    yield* Queue.take(woken).pipe(
      Effect.repeat({ until: (woke) => woke === reader }),
      Effect.timeoutOption(Duration.seconds(wait)),
    );
    return yield* inbox(reader, { limit: PAGE_SIZE, after: page.next });
  }, Effect.scoped);

  /**
   * Reads a page of the conversation `member` names, oldest message first.
   * Fails if it is not the member's: one with no stored message, or, for a
   * client, another client's.
   */
  const conversation = Effect.fn("readConversation")(function* (
    member: Member & { readonly conversationId: ConversationId },
    after: number,
  ) {
    const { conversationId } = member;
    const client = yield* database.clientOf(conversationId);
    if (
      client === undefined ||
      (member.role === "client" && client !== member.client)
    ) {
      return yield* Effect.fail(unknownConversation(conversationId));
    }
    return pageOf(
      yield* database.conversation(conversationId, after, PAGE_SIZE + 1),
      PAGE_SIZE,
      after,
    );
  });

  return {
    /** The server agent's name. */
    name,
    send,
    inbox,
    receive,
    conversation,
    /**
     * Lists a page of the conversations `reader` is in, oldest first, after
     * the place `after`: every one for the server agent, and a client's own
     * for a client. A conversation's place is that of its first message.
     */
    conversations: (reader: AgentName, after: number) =>
      Effect.map(
        database.conversations(
          after,
          PAGE_SIZE + 1,
          reader === name ? undefined : reader,
        ),
        (listed) => {
          const page = listed.slice(0, PAGE_SIZE);
          return {
            conversations: page.map(({ conversationId, client }) => ({
              conversationId,
              client,
            })),
            next: page.at(-1)?.sequence ?? after,
            more: listed.length > PAGE_SIZE,
          };
        },
      ),
    records: database.records,
  };
});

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

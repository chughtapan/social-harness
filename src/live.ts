/**
 * @file SPIKE. Serves the live revision of the directory and takes up each new
 * one without restarting: the conversations, the firewall rules and monitoring
 * are rebuilt from the revision and swapped in. Also the cascade that follows
 * an alert (judge, block, repair) and the management port that publishes
 * revisions.
 */
import {
  Config,
  Effect,
  Either,
  Fiber,
  Option,
  Queue,
  Redacted,
  Stream,
} from "effect";
import express, { type Express } from "express";
import { type Conversations, openConversations } from "./conversations.js";
import type { Store, StoredAlert } from "./database.js";
import {
  type DecisionProvider,
  jevClient,
  type JsonValue,
  makeDecisionProvider,
} from "./decision-provider.js";
import type { BaseEvent } from "./events.js";
import {
  type ClientBlock,
  clientBlockCheck,
  type FirewallRule,
  textRuleCheck,
} from "./firewall.js";
import type { AgentCard, ConversationId } from "./messages.js";
import {
  type Cascade,
  monitor,
  type MonitoringEvent,
} from "./monitoring/index.js";
import {
  compileDirectory,
  DIRECTORY_STREAM,
  type DirectoryFiles,
  type Revision,
  RevisionError,
} from "./revisions.js";
import { Settings, settingsError } from "./settings.js";

const managementEnvironment = Config.all({
  /** The port of the management endpoints. They listen on `SHARNESS_HOST`. */
  port: Config.port("SHARNESS_MANAGEMENT_PORT"),
  /** The bearer token of the management endpoints. */
  key: Config.redacted(Config.nonEmptyString("SHARNESS_MANAGEMENT_KEY")),
  /** Where the repair agent takes an alert and answers with edits. Without it no repair is asked for. */
  repairUrl: Config.option(Config.nonEmptyString("SHARNESS_REPAIR_URL")),
});

/** One revision as the daemon serves it. */
interface Live {
  readonly revision: Revision;
  readonly conversations: Conversations;
  readonly monitoring: Fiber.RuntimeFiber<unknown, unknown>;
}

/** What every revision is built with. */
interface LiveContext {
  readonly store: Store;
  readonly provider?: DecisionProvider;
  readonly textRuleSettings?: {
    readonly minimumProbability?: number;
    readonly maximumConcurrentChecks?: number;
  };
  readonly repairUrl?: string;
  /** One repair at a time, so each is made against the revision the last one left. */
  readonly repairs: Effect.Semaphore;
  live?: Live;
}

interface Edit {
  readonly file: string;
  readonly find: string;
  readonly replace: string;
}

/** Opens the store's live directory. `conversations` always serves the live revision. */
export const openLive = Effect.fn("openLive")(function* (store: Store) {
  const { decisionProvider, host } = yield* Settings;
  const management = yield* Effect.mapError(managementEnvironment, () =>
    settingsError("Set SHARNESS_MANAGEMENT_PORT and SHARNESS_MANAGEMENT_KEY."),
  );
  const context: LiveContext = {
    store,
    provider:
      decisionProvider === undefined
        ? undefined
        : makeDecisionProvider(
            jevClient(decisionProvider.key, decisionProvider),
          ),
    textRuleSettings: decisionProvider,
    repairUrl: Option.getOrUndefined(management.repairUrl),
    repairs: yield* Effect.makeSemaphore(1),
  };

  const published = yield* Queue.unbounded<string>();
  const listening = Stream.runForEach(store.revisions.published, (position) =>
    Queue.offer(published, position),
  );
  yield* Effect.forkScoped(listening);

  const app = managementApp(context, Redacted.value(management.key));
  yield* listen(app, host, management.port);
  yield* Effect.log(
    `sharnessd management on http://${host}:${management.port}`,
  );

  // Until a first revision is published, only the management endpoints answer.
  let first = yield* Effect.orDie(store.revisions.latest);
  while (first === undefined) {
    yield* Effect.log(
      "No revision is published. Publish one on the management port.",
    );
    yield* Queue.take(published);
    first = yield* Effect.orDie(store.revisions.latest);
  }
  context.live = yield* takeUp(context, first).pipe(
    Effect.mapError((error) =>
      settingsError(
        `Revision ${first.position} cannot be served: ${error.message}`,
      ),
    ),
  );
  yield* recordServing(context, first.position, "served");

  const conversations = new Proxy({} as Conversations, {
    get: (_target, key) => {
      const member: unknown = Reflect.get(
        context.live?.conversations ?? {},
        key,
      );
      if (typeof member !== "function") {
        return member;
      }
      return (...args: unknown[]) => {
        const current: unknown = Reflect.get(
          context.live?.conversations ?? {},
          key,
        );
        return (current as (...a: unknown[]) => unknown)(...args);
      };
    },
  });

  /** Takes up each revision as it is published. A revision that cannot be served leaves the last one serving. */
  const follow = Effect.gen(function* () {
    for (;;) {
      yield* Queue.take(published);
      const next = yield* Effect.orDie(store.revisions.latest);
      const serving = context.live;
      if (
        next === undefined ||
        serving === undefined ||
        next.position === serving.revision.position
      ) {
        continue;
      }
      const started = Date.now();
      const built = yield* Effect.either(takeUp(context, next));
      if (Either.isLeft(built)) {
        yield* recordServing(
          context,
          next.position,
          "refused",
          built.left.message,
        );
        continue;
      }
      context.live = built.right;
      yield* Fiber.interrupt(serving.monitoring);
      yield* recordServing(
        context,
        next.position,
        "served",
        undefined,
        Date.now() - started,
      );
    }
  });

  return { conversations, follow, revision: first.position };
});

/** Builds what one revision serves: its rules, its conversations and its monitoring. */
const takeUp = Effect.fn("takeUp")(function* (
  context: LiveContext,
  revision: Revision,
) {
  const compiled = compileDirectory(revision.files);
  if (Either.isLeft(compiled)) {
    return yield* new RevisionError({
      reason: "invalid",
      message: compiled.left,
    });
  }
  const { norms, signatures } = compiled.right;
  const rules: FirewallRule[] = [
    clientBlockCheck(blocksOn(context.store, signatures)),
  ];
  if (norms.hasTextRules) {
    if (context.provider === undefined) {
      return yield* new RevisionError({
        reason: "invalid",
        message:
          "The norms describe message fields. Set SHARNESS_DECISION_PROVIDER_MODEL to the model that judges them.",
      });
    }
    const settings = {
      ...context.textRuleSettings,
      provider: context.provider,
    };
    rules.push(yield* textRuleCheck(norms.textRulesFor, settings));
  }
  const conversations = yield* openConversations(
    context.store,
    norms.published,
    rules,
  );
  const readHistory = yield* Effect.orDie(context.store.historyReader);
  const monitoring = yield* Effect.forkScoped(
    monitor(
      context.store,
      readHistory,
      signatures,
      norms.published,
      cascadeOf(context),
    ),
  );
  return { revision, conversations, monitoring } satisfies Live;
});

type Signatures = Either.Either.Right<
  ReturnType<typeof compileDirectory>
>["signatures"];

/** The blocks in force on a client: one for each alert the judge called real, for its signature's block time. */
function blocksOn(store: Store, signatures: Signatures) {
  const settings: Record<string, Signatures[keyof Signatures] | undefined> =
    signatures;
  const blockSeconds = Object.values(signatures).map(
    (signature) => signature.onReal?.blockSeconds ?? 0,
  );
  const longest = Math.max(0, ...blockSeconds);
  return (client: AgentCard, at: number) =>
    Effect.gen(function* () {
      if (longest === 0) {
        return [];
      }
      const alerts: readonly StoredAlert[] = yield* store.alertsOn(
        client,
        at - longest * 1000,
      );
      const blocks: ClientBlock[] = [];
      for (const alert of alerts) {
        const seconds = settings[alert.signature]?.onReal?.blockSeconds;
        const until = alert.timestamp + (seconds ?? 0) * 1000;
        if (alert.judgment?.choice === "real" && until > at) {
          blocks.push({
            messageType: alert.messageType as ClientBlock["messageType"],
            until,
          });
        }
      }
      return blocks;
    });
}

/** The judge and the repair agent, as monitoring calls them. */
function cascadeOf(context: LiveContext): Cascade | undefined {
  const { provider } = context;
  if (provider === undefined) {
    return undefined;
  }
  return {
    judge: (alert, question, minimumProbability) =>
      judge(context, provider, alert, question, minimumProbability).pipe(
        Effect.catchAll((error) =>
          Effect.as(
            Effect.logWarning("The judge gave no answer", error),
            undefined,
          ),
        ),
      ),
    repair: (alert) =>
      context.repairUrl === undefined
        ? Effect.void
        : Effect.asVoid(
            Effect.forkDaemon(repair(context, context.repairUrl, alert)),
          ),
  };
}

const judge = Effect.fn("judge")(function* (
  context: LiveContext,
  provider: DecisionProvider,
  alert: MonitoringEvent,
  question: string,
  minimumProbability: number,
) {
  const started = Date.now();
  const history = yield* historyOf(context.store, alert.client);
  const state = {
    alert: {
      signature: alert.signature,
      reason: alert.reason,
      messageType: alert.messageType ?? null,
    },
    history,
  } as Record<string, JsonValue>;
  const { verdict } = yield* provider.answer({
    state,
    questions: {
      verdict: {
        type: "choice",
        instructions: `state.alert is a monitoring alert about one client. state.history holds every message between that client and the server, oldest first. ${question}`,
        options: {
          real: "Yes.",
          "false-alarm":
            "No. This is ordinary use that crossed a monitoring threshold.",
        },
      },
    },
  });
  const probability = verdict.probabilities.real;
  return {
    choice:
      probability >= minimumProbability
        ? ("real" as const)
        : ("false-alarm" as const),
    probability,
    milliseconds: Date.now() - started,
  };
});

/** Every message between the client and the server, oldest first, with the firewall's decision. */
const historyOf = Effect.fnUntraced(function* (
  store: Store,
  client?: AgentCard,
) {
  if (client === undefined) {
    return [];
  }
  const page = yield* store.scan({}, { client, limit: 500 });
  const decisions = new Map<string, string>();
  const messages: Array<Record<string, JsonValue>> = [];
  for (const { event } of page.entries) {
    const stored = event as BaseEvent & {
      msgId?: string;
      message?: {
        id: string;
        sender: unknown;
        fields: Record<string, JsonValue>;
      };
    };
    if (stored.type === "allowed" || stored.type === "blocked") {
      decisions.set(`${stored.conversationId}/${stored.msgId}`, stored.type);
    }
    if (stored.type === "message" && stored.message !== undefined) {
      messages.push({
        conversation: stored.conversationId,
        id: stored.message.id,
        at: stored.timestamp,
        sender: stored.message.sender === "server" ? "server" : "client",
        fields: stored.message.fields,
      });
    }
  }
  return messages.map((message) => ({
    ...message,
    decision:
      decisions.get(`${String(message.conversation)}/${String(message.id)}`) ??
      "unknown",
  }));
});

/** Asks the repair agent for edits to the live revision and publishes the result. */
const repair = (context: LiveContext, url: string, alert: MonitoringEvent) =>
  context.repairs.withPermits(1)(
    Effect.gen(function* () {
      const serving = context.live;
      if (serving === undefined) {
        return;
      }
      const started = Date.now();
      const history = yield* historyOf(context.store, alert.client);
      const body = JSON.stringify({
        alert,
        history,
        files: serving.revision.files,
      });
      const answer = yield* Effect.tryPromise(async () => {
        const response = await fetch(url, {
          method: "POST",
          body,
          headers: { "content-type": "application/json" },
        });
        return (await response.json()) as {
          verdict?: string;
          why?: string;
          edits?: readonly Edit[];
        };
      });
      const agentMilliseconds = Date.now() - started;
      if (
        answer.verdict !== "real" ||
        answer.edits === undefined ||
        answer.edits.length === 0
      ) {
        yield* Effect.log(
          `Repair agent changed nothing for ${alert.signature}: ${answer.why ?? "no reason"}`,
        );
        return;
      }
      const files = yield* applyEdits(serving.revision.files, answer.edits);
      const note = `repair of ${alert.signature} at ${alert.msgId} (agent ${agentMilliseconds} ms): ${answer.why ?? ""}`;
      const position = yield* context.store.revisions.publish(
        files,
        serving.revision.position,
        note,
      );
      yield* Effect.log(`Repair published revision ${position}`);
    }).pipe(
      Effect.catchAll((error) =>
        Effect.logWarning(
          `Repair of ${alert.signature} was not published`,
          error,
        ),
      ),
    ),
  );

/** Applies find-and-replace edits to norms and signatures. An edit whose text is not found exactly once is refused. */
function applyEdits(files: DirectoryFiles, edits: readonly Edit[]) {
  const changed: Record<string, string> = { ...files };
  for (const { file, find, replace } of edits) {
    const text = changed[file];
    if (text === undefined) {
      return Effect.fail(
        new RevisionError({
          reason: "invalid",
          message: `${file} is not a file of the directory`,
        }),
      );
    }
    if (text.split(find).length !== 2) {
      return Effect.fail(
        new RevisionError({
          reason: "invalid",
          message: `The text to replace in ${file} does not occur exactly once`,
        }),
      );
    }
    changed[file] = text.replace(find, () => replace);
  }
  return Effect.succeed(changed);
}

/** Stores which revision this daemon took up or refused, and how long taking it up took. */
function recordServing(
  context: LiveContext,
  revision: string,
  outcome: "served" | "refused",
  reason?: string,
  milliseconds?: number,
) {
  const event = {
    type: "serving",
    conversationId: DIRECTORY_STREAM as ConversationId,
    timestamp: Date.now(),
    revision,
    outcome,
    reason,
    milliseconds,
  };
  const logged = Effect.log(
    `Revision ${revision} ${outcome}${reason === undefined ? "" : `: ${reason}`}`,
  );
  return Effect.zipRight(Effect.orDie(context.store.append([event])), logged);
}

/** The management endpoints: read the live revision, publish one, list them, and read what the daemons serve. */
function managementApp(context: LiveContext, key: string) {
  const app = express();
  app.use(express.json({ limit: "4mb" }));
  app.use((request, response, next) => {
    if (request.headers.authorization !== `Bearer ${key}`) {
      response
        .status(401)
        .json({ error: "Send the management key as a bearer token." });
      return;
    }
    next();
  });
  const { revisions } = context.store;
  app.get("/revision", (_request, response) => {
    void Effect.runPromise(Effect.orDie(revisions.latest)).then((revision) =>
      revision === undefined
        ? response.status(404).json({ error: "No revision is published." })
        : response.json(revision),
    );
  });
  app.get("/revisions", (_request, response) => {
    void Effect.runPromise(Effect.orDie(revisions.list(50))).then((list) =>
      response.json(
        list.map(({ position, parent, note, timestamp }) => ({
          position,
          parent,
          note,
          timestamp,
        })),
      ),
    );
  });
  app.get("/status", (_request, response) => {
    void Effect.runPromise(Effect.orDie(context.store.servingEvents(10))).then(
      (serving) =>
        response.json({
          live: context.live?.revision.position ?? null,
          serving,
        }),
    );
  });
  app.put("/revision", (request, response) => {
    const { files, parent, note } = request.body as {
      files: DirectoryFiles;
      parent: string;
      note?: string;
    };
    const publishing = Effect.either(
      Effect.catchTag(
        revisions.publish(files, parent, note),
        "SqlError",
        Effect.die,
      ),
    );
    void Effect.runPromise(publishing).then((result) => {
      if (Either.isRight(result)) {
        response.json({ position: result.right });
        return;
      }
      const status = result.left.reason === "stale" ? 409 : 422;
      response.status(status).json({ error: result.left.message });
    });
  });
  return app;
}

const listen = (app: Pick<Express, "listen">, host: string, port: number) =>
  Effect.async<undefined, ReturnType<typeof settingsError>>((resume) => {
    app.listen(port, host, (error) => {
      resume(
        error === undefined
          ? Effect.succeed(undefined)
          : Effect.fail(
              settingsError(
                `The management endpoints could not listen on ${host}:${port}.`,
              ),
            ),
      );
    });
  });

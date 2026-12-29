/** @file Delivers approved customer messages to a local Salon. */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Schema } from "effect";

/** The caller may show the message to the customer. Delivery is never retried here. */
export class SalonError extends Error {
  override readonly name = "SalonError";
  /** The salon's suggested wait, when it supplied one. */
  readonly retryAfterSeconds?: number;

  constructor(message: string, retryAfterSeconds?: number) {
    super(message);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

function limited(headers: Headers) {
  const wait = headers.get("Retry-After");
  const seconds = Number(wait);
  const message = "The salon has reached its request limit.";
  if (!wait || !/^\d+$/.test(wait) || !Number.isSafeInteger(seconds)) {
    return new SalonError(`${message} Please try again later.`);
  }
  const unit = seconds === 1 ? "second" : "seconds";
  return new SalonError(`${message} Try again in ${seconds} ${unit}.`, seconds);
}

function timedOut() {
  return new SalonError(
    "The salon took too long to reply. Your request may still be in progress.",
  );
}

function unavailable() {
  return new SalonError(
    "The salon is unavailable. We couldn’t confirm the result of your request.",
  );
}

const readReceipt = Schema.decodeUnknownSync(
  Schema.Struct({
    chat_id: Schema.NonEmptyString,
    turn: Schema.Int.pipe(Schema.positive()),
    status: Schema.Literal("open", "ended", "transferred"),
    reply: Schema.NonEmptyString,
  }),
);

function sender(
  port: number,
  token: string | undefined,
  lifetime: AbortSignal,
) {
  const endpoint = `http://127.0.0.1:${port}/agent/chats`;
  const chats = new Map<string, string>();
  const busy = new Set<string>();
  /** Use a distinct key for each customer conversation and await each turn before the next. */
  return async function send(conversationId: string, text: string) {
    if (lifetime.aborted) throw new SalonError("The salon is closed.");
    if (busy.has(conversationId)) {
      throw new SalonError("Wait for the salon’s previous reply.");
    }
    busy.add(conversationId);
    const chat = chats.get(conversationId);
    const url = chat
      ? `${endpoint}/${encodeURIComponent(chat)}/messages`
      : endpoint;
    const body = chat ? { text } : { agent: "Social Harness", message: text };
    const timeout = AbortSignal.timeout(180_000);
    try {
      const response = await fetch(url, {
        method: "POST",
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.any([lifetime, timeout]),
      });
      if (response.status === 429) throw limited(response.headers);
      if (response.status === 408 || response.status === 504) throw timedOut();
      if (response.status >= 500) throw unavailable();
      if (!response.ok)
        throw new SalonError("The salon couldn’t accept this request.");
      const {
        chat_id: chatId,
        turn,
        status,
        reply,
      } = readReceipt(await response.json());
      if (chat && chat !== chatId) {
        throw new SalonError(
          "The salon’s reply didn’t match this conversation.",
        );
      }
      chats.set(conversationId, chatId);
      return { chatId, turn, status, reply };
    } catch (error) {
      if (error instanceof SalonError) throw error;
      if (lifetime.aborted) throw new SalonError("The salon is closed.");
      if (timeout.aborted) throw timedOut();
      throw unavailable();
    } finally {
      busy.delete(conversationId);
    }
  };
}

/** Only a Salon launched for this visit is stopped on close. */
export async function startSalon(checkout: string, visit?: AbortSignal) {
  visit?.throwIfAborted();
  const controller = new AbortController();
  const lifetime = visit
    ? AbortSignal.any([controller.signal, visit])
    : controller.signal;
  const url = process.env.SALON_URL;
  if (url !== undefined) {
    const port = Number(/^http:\/\/127\.0\.0\.1:(\d{1,5})\/?$/.exec(url)?.[1]);
    if (!port || port > 65535) {
      throw new SalonError("Set SALON_URL to http://127.0.0.1:<port>.");
    }
    return {
      provider: "external" as const,
      send: sender(port, process.env.SALON_AGENT_TOKEN, lifetime),
      async close() {
        controller.abort();
      },
    };
  }

  const provider = process.env.SALON_PROVIDER ?? "scripted";
  if (provider !== "scripted" && provider !== "anthropic") {
    throw new SalonError("Set SALON_PROVIDER to scripted or anthropic.");
  }
  const python = resolve(checkout, ".venv/bin/python");
  const launcher = fileURLToPath(new URL("./serve.py", import.meta.url));
  const token = randomUUID();
  const child = spawn(python, ["-I", "-B", launcher, provider], {
    // The parent handles terminal signals and closes the salon's pipe on shutdown.
    detached: true,
    cwd: checkout,
    env: {
      HOME: process.env.HOME,
      PATH: process.env.PATH,
      ANTHROPIC_API_KEY:
        provider === "anthropic" ? process.env.ANTHROPIC_API_KEY : undefined,
      SALON_AGENT_TOKEN: token,
    },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const lines = createInterface({ input: child.stdout });
  lifetime.addEventListener(
    "abort",
    () => {
      if (child.stdin.writable) child.stdin.end();
    },
    { once: true },
  );
  child.once("error", () => controller.abort());
  child.once("exit", () => controller.abort());
  const stopped = new Promise<void>((done) =>
    child.once("close", () => done()),
  );
  async function close() {
    controller.abort();
    // A stuck import or an unresponsive worker should not block the next visit.
    const deadline = setTimeout(() => child.kill("SIGKILL"), 5000);
    await stopped;
    clearTimeout(deadline);
  }
  try {
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(30_000)]);
    const [line] = await once(lines, "line", { signal });
    const port = Schema.decodeUnknownSync(Schema.NumberFromString)(line);
    return { provider, send: sender(port, token, lifetime), close };
  } catch {
    await close();
    visit?.throwIfAborted();
    throw new SalonError(
      "The local salon couldn’t start. Check its Python environment and provider configuration.",
    );
  }
}

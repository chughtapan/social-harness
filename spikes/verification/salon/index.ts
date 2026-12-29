/** @file Delivers approved customer messages to a disposable local Salon. */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { Schema } from "effect";

const readReceipt = Schema.decodeUnknownSync(
  Schema.Struct({
    chat_id: Schema.NonEmptyString,
    turn: Schema.Int.pipe(Schema.positive()),
    status: Schema.Literal("open", "ended", "transferred"),
    reply: Schema.NonEmptyString,
  }),
);

function sender(port: number, token: string, lifetime: AbortSignal) {
  const endpoint = `http://127.0.0.1:${port}/agent/chats`;
  const chats = new Map<string, string>();
  const busy = new Set<string>();
  /** Use a distinct key for each customer conversation and await each turn before the next. */
  return async function send(conversationId: string, text: string) {
    lifetime.throwIfAborted();
    if (busy.has(conversationId)) {
      throw new Error("Wait for the salon’s previous reply.");
    }
    busy.add(conversationId);
    const chat = chats.get(conversationId);
    const url = chat
      ? `${endpoint}/${encodeURIComponent(chat)}/messages`
      : endpoint;
    const body = chat ? { text } : { agent: "Social Harness", message: text };
    try {
      const response = await fetch(url, {
        method: "POST",
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.any([lifetime, AbortSignal.timeout(180_000)]),
      });
      if (!response.ok) {
        throw new Error(`Salon request failed (HTTP ${response.status}).`);
      }
      const {
        chat_id: chatId,
        turn,
        status,
        reply,
      } = readReceipt(await response.json());
      if (chat && chat !== chatId) {
        throw new Error("The reply belongs to a different salon chat.");
      }
      chats.set(conversationId, chatId);
      return { chatId, turn, status, reply };
    } finally {
      busy.delete(conversationId);
    }
  };
}

/** Start a local Salon checkout with its own Python environment. Close it when the demo ends. */
export async function startSalon(checkout: string) {
  const python = resolve(checkout, ".venv/bin/python");
  const launcher = fileURLToPath(new URL("./serve.py", import.meta.url));
  const token = randomUUID();
  const child = spawn(python, ["-I", "-B", launcher], {
    env: {
      HOME: process.env.HOME,
      PATH: process.env.PATH,
      SALON_AGENT_TOKEN: token,
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout });
  const lifetime = new AbortController();
  child.once("exit", () => lifetime.abort());
  const stopped = once(child, "close");
  async function close() {
    lifetime.abort();
    if (child.stdin.writable) child.stdin.end();
    await stopped;
  }
  try {
    const [line] = await Promise.race([
      once(lines, "line"),
      stopped.then(() => {
        throw new Error("Salon did not start. Check its Python environment.");
      }),
    ]);
    const port = Schema.decodeUnknownSync(Schema.NumberFromString)(line);
    return { send: sender(port, token, lifetime.signal), close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** @file Exercises the TypeScript hook at the PAP service and agent boundaries. */

import type {
  CompanyService,
  Reply,
  Turn,
} from "@datalayer/personal-agent-protocol/server";
import { scopedLive as it } from "@effect/vitest";
import { Effect, FastCheck as fc } from "effect";
import { expect } from "vitest";
import {
  enforcement,
  type HookOptions,
  UNANSWERED,
} from "../references/hook.js";

const feedback = ["Do not share the address.", "Ask for a time instead."];
const turn: Turn = {
  conversationId: "cnv_shop",
  author: "agent",
  scopes: [],
  clientId: "https://agent.example/agent.json",
  isDirect: false,
  supportsOperations: false,
  context: {},
};

function shop(
  answer?: (input: Turn) => readonly Reply[],
  send?: HookOptions["send"],
) {
  const turns: Turn[] = [];
  const logs: string[] = [];
  const checked: unknown[] = [];
  const hook = enforcement({
    sharnessUrl: "https://sharness.example",
    apiKey: "test",
    log: (line) => logs.push(line),
    send:
      send ??
      ((request) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const body = yield* Effect.tryPromise(() => request.text());
            const message: unknown = JSON.parse(body);
            checked.push(message);
            return Response.json(
              body.includes("address")
                ? { type: "blocked", feedback }
                : { type: "allowed" },
            );
          }),
        )),
  });
  const agent = hook.agent({
    respond: (input) => {
      turns.push(input);
      return Promise.resolve(
        answer?.(input) ?? [{ text: `re: ${input.text}` }],
      );
    },
  });
  const respond = (
    input: Partial<Turn>,
    headers: Record<string, string> = {},
  ) => {
    const reply = () => agent.respond({ ...turn, ...input });
    const service: Pick<CompanyService, "handle"> = hook.service({
      handle: () =>
        Effect.runPromise(
          Effect.gen(function* () {
            const body = yield* Effect.tryPromise(reply);
            return { status: 200, headers: {}, body };
          }),
        ),
    });
    return Effect.tryPromise(() =>
      service.handle({
        method: "POST",
        url: "https://shop.example/poppy/conversations",
        headers,
      }),
    );
  };
  return { respond, turns, checked, logs };
}

it.prop(
  "checks each reply once under the proxy's initial ID and then the server's ID",
  [
    fc.array(fc.string({ minLength: 1, maxLength: 20 }), {
      minLength: 1,
      maxLength: 4,
    }),
  ],
  ([later]) =>
    Effect.gen(function* () {
      const { respond, checked } = shop();
      yield* respond(
        { text: "first" },
        { "sharness-conversation": "first-id" },
      );
      for (const text of later) {
        yield* respond({ text });
      }
      expect(checked).toMatchObject(
        ["first", ...later].map((text, index) => ({
          conversationId: index === 0 ? "first-id" : turn.conversationId,
          sender: "server",
          message: { text: `re: ${text}` },
        })),
      );
    }),
  { fastCheck: { numRuns: 10 } },
);

it("retries a blocked reply once with feedback and withholds a second blocked answer", () =>
  Effect.gen(function* () {
    const { respond, turns } = shop(({ text = "" }) => [
      {
        text:
          text.includes(feedback.join("\n")) && text.endsWith("where")
            ? "at noon"
            : "the address",
      },
    ]);
    expect((yield* respond({ text: "where" })).body).toEqual([
      { text: "at noon" },
    ]);
    expect((yield* respond({ text: "always" })).body).toEqual([
      { text: UNANSWERED },
    ]);
    expect(turns).toHaveLength(4);
    expect(turns[1]?.text).toContain(feedback.join("\n"));
    expect(turns[1]?.text).toContain("where");
  }));

it("answers blocked first and later messages with feedback without calling the agent", () =>
  Effect.gen(function* () {
    const { respond, turns, checked } = shop();
    const blocked = {
      "sharness-feedback": encodeURIComponent(feedback.join("\n")),
    };
    const reply = [{ text: feedback.join("\n") }];
    expect(
      (yield* respond(
        { text: "my address" },
        { ...blocked, "sharness-conversation": "initial" },
      )).body,
    ).toEqual(reply);
    expect((yield* respond({ text: "one" })).body).toEqual([
      { text: "re: one" },
    ]);
    expect((yield* respond({ text: "my address" }, blocked)).body).toEqual(
      reply,
    );
    expect(turns.map(({ text }) => text)).toEqual(["one"]);
    expect(checked).toMatchObject([
      { sender: "server", message: { text: "re: one" } },
    ]);
  }));

it("preserves structured turns and separate text and data replies", () =>
  Effect.gen(function* () {
    const asked = { norm: "booking", type: "ask", day: "monday" };
    const replies = [
      { text: "Not on monday." },
      { data: { ...asked, day: "tuesday" } },
    ];
    const { respond, turns, checked } = shop(() => replies);
    expect((yield* respond({ data: asked })).body).toEqual(replies);
    expect(turns).toMatchObject([{ data: asked }]);
    expect(checked).toMatchObject(
      replies.map((message) => ({ sender: "server", message })),
    );
  }));

it("asks for a single content type before checking a mixed reply", () =>
  Effect.gen(function* () {
    const data = { norm: "booking", type: "ask", day: "tuesday" };
    const { respond, turns, checked } = shop(({ text }) =>
      text === "when" ? [{ text: "Tuesday", data }] : [{ data }],
    );
    expect((yield* respond({ text: "when" })).body).toEqual([{ data }]);
    expect(turns).toHaveLength(2);
    expect(turns[1]?.text).toContain("Give a reply text or data, not both.");
    expect(checked).toMatchObject([{ sender: "server", message: { data } }]);
  }));

it("withholds the reply and logs once when Social Harness is unreachable", () =>
  Effect.gen(function* () {
    const { respond, logs } = shop(undefined, () =>
      Promise.reject(new Error("connection refused")),
    );
    expect((yield* respond({ text: "hello" })).body).toEqual([
      { text: UNANSWERED },
    ]);
    expect(logs).toHaveLength(1);
  }));

it("withholds a reply for an unknown conversation", () =>
  Effect.gen(function* () {
    const { respond } = shop(undefined, () =>
      Promise.resolve(new Response(null, { status: 404 })),
    );
    expect((yield* respond({ text: "hello" })).body).toEqual([
      { text: UNANSWERED },
    ]);
  }));

it("delivers a Direct Conversation opening without a check", () =>
  Effect.gen(function* () {
    const opening = [{ text: "Your order has shipped." }];
    const { respond, checked } = shop(() => opening);
    expect((yield* respond({ isDirect: true, opening: true })).body).toEqual(
      opening,
    );
    expect(checked).toEqual([]);
  }));

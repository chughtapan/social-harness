/** @file A batch preserves each question's answer shape and option names. */
import { effect as it } from "@effect/vitest";
import { Effect } from "effect";
import { expect, expectTypeOf } from "vitest";
import {
  boolean,
  choice,
  type DecisionResponse,
  makeDecisionProvider,
} from "./decision-provider.js";

const input = {
  state: { fields: { text: "3 pm" }, times: ["3 pm", "5 pm"] },
  questions: {
    available: boolean({ instructions: "Is the requested time available?" }),
    topic: choice({
      instructions: "What is the topic?",
      options: { time: "A time", place: "A location" },
    }),
  },
};

const answers = {
  available: { choice: "no", probabilities: { yes: 0.3, no: 0.7 } },
  topic: { choice: "time", probabilities: { time: 0.95, place: 0.05 } },
};

function ask(batch: DecisionResponse["answers"]) {
  return makeDecisionProvider({
    timeoutMilliseconds: 1000,
    answer: () => Effect.succeed({ answers: batch }),
  }).answer(input);
}

it("returns the probability of yes and the chosen option with its distribution", () =>
  Effect.gen(function* () {
    const result = yield* ask(answers);
    expectTypeOf(result.available.probability).toEqualTypeOf<number>();
    expectTypeOf(result.topic.value).toEqualTypeOf<"time" | "place">();
    expect(result).toEqual({
      available: { probability: 0.3 },
      topic: { value: "time", probabilities: { time: 0.95, place: 0.05 } },
    });
  }));

it.each([
  { reason: "a missing question", batch: { topic: answers.topic } },
  {
    reason: "a missing probability",
    batch: {
      ...answers,
      topic: { ...answers.topic, probabilities: { time: 0.9 } },
    },
  },
  {
    reason: "a choice outside the options",
    batch: { ...answers, topic: { ...answers.topic, choice: "date" } },
  },
  {
    reason: "an invalid yes-or-no answer",
    batch: { ...answers, available: { ...answers.available, choice: "maybe" } },
  },
])("rejects a batch with $reason", ({ batch }) =>
  Effect.gen(function* () {
    const result = yield* Effect.flip(ask(batch));
    expect(result.transient).toBe(false);
  }),
);

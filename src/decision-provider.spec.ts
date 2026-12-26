/** @file What an answer of the decision provider must be for its caller to rely on it. */

import { it } from "@effect/vitest";
import { FastCheck as fc } from "effect";
import { expect } from "vitest";
import { confidentChoice } from "./decision-provider.js";

const probability = fc.constantFrom(0, 0.2, 0.5, 0.8, 1);

it.prop(
  "relies on the chosen option only when its probability reaches the minimum and no other option is likelier",
  [
    fc.record({ yes: probability, no: probability, unsure: probability }),
    fc.constantFrom<"yes" | "no" | "unsure">("yes", "no", "unsure"),
    probability,
  ],
  ([probabilities, value, minimumProbability]) => {
    const chosen = probabilities[value];
    const isConfident =
      chosen >= minimumProbability &&
      Object.values(probabilities).every((other) => other <= chosen);
    expect(confidentChoice({ value, probabilities }, minimumProbability)).toBe(
      isConfident ? value : undefined,
    );
  },
);

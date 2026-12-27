/** @file Builds decision provider responses from the answers a test assigns to rules. */

import { Schema } from "effect";
import type {
  DecisionRequest,
  DecisionResponse,
} from "../../src/decision-provider.js";

const StateRules = Schema.Struct({
  rules: Schema.Array(Schema.Struct({ id: Schema.String })),
});

/** One answer exactly as a provider reports it. */
export type Answer = DecisionResponse["answers"][string];

/** Supply answers by rule ID. Unlisted rules get `otherwise` with probability one. */
export function answersTo(
  request: DecisionRequest,
  choices: Readonly<Record<string, Answer>> = {},
  otherwise = "compliant",
): DecisionResponse {
  const ruleIds = ruleIdsOf(request);
  const answers: Record<string, Answer> = {};
  const questions = Object.entries(request.questions);
  for (const [index, [id, question]] of questions.entries()) {
    const chosen = choices[ruleIds[index] ?? ""];
    answers[id] =
      chosen ?? certainAnswer(otherwise, Object.keys(question.criteria));
  }
  return { answers };
}

function certainAnswer(selected: string, choices: readonly string[]): Answer {
  const probabilities: Record<string, number> = {};
  for (const choice of choices) {
    probabilities[choice] = Number(choice === selected);
  }
  return { choice: selected, probabilities };
}

function ruleIdsOf(request: DecisionRequest): readonly string[] {
  const state: unknown = JSON.parse(request.state);
  const { rules } = Schema.decodeUnknownSync(StateRules)(state);
  return rules.map((rule) => rule.id);
}

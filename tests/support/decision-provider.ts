/** @file Builds decision provider responses from the answers a test assigns to descriptions. */

import { Schema } from "effect";
import type {
  DecisionRequest,
  DecisionResponse,
} from "../../src/decision-provider.js";

const StateDescription = Schema.Struct({ description: Schema.String });

/** One answer exactly as a provider reports it. */
export type Answer = DecisionResponse["answers"][string];

/** Supply answers by field description. Unlisted descriptions use `otherwise`. */
export function answersTo(
  request: DecisionRequest,
  choices: Readonly<Record<string, Answer>> = {},
  otherwise = "compliant",
): DecisionResponse {
  const chosen = choices[descriptionOf(request)];
  const answers: Record<string, Answer> = {};
  for (const [id, question] of Object.entries(request.questions)) {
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

function descriptionOf(request: DecisionRequest): string {
  const state: unknown = JSON.parse(request.state);
  return Schema.decodeUnknownSync(StateDescription)(state).description;
}

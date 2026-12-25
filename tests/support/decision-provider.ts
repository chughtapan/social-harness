/** @file A decision provider's answers, for the tests of the firewall and of what sits on it. */

import { Schema } from "effect";
import type {
  DecisionClient,
  DecisionRequest,
  DecisionResponse,
} from "../../src/decision-provider.js";

/** How a test's provider answers. The test's firewall gives it its limits. */
export type Answering = Pick<DecisionClient, "answer">;

/** One answer exactly as a provider reports it. */
export type Answer = DecisionResponse["answers"][string];

/**
 * A provider's answer to each question of `request`: the choice `choices`
 * gives the question's rule, with certainty unless it is a full answer, and
 * `otherwise` for every other rule.
 */
export function answersTo(
  request: DecisionRequest,
  choices: Readonly<Record<string, string | Answer>> = {},
  otherwise = "compliant",
): DecisionResponse {
  const ruleIds = ruleIdsOf(request);
  const answers: Record<string, Answer> = {};
  const questions = Object.entries(request.questions);
  for (const [index, [id, question]] of questions.entries()) {
    const selected = choices[ruleIds[index] ?? ""] ?? otherwise;
    answers[id] =
      typeof selected === "string"
        ? certainAnswer(selected, Object.keys(question.criteria))
        : selected;
  }
  return { answers };
}

/** The answer that picks `selected` among `choices` with certainty. */
function certainAnswer(selected: string, choices: readonly string[]): Answer {
  const probabilities: Record<string, number> = {};
  for (const choice of choices) {
    probabilities[choice] = Number(choice === selected);
  }
  return { choice: selected, probabilities };
}

/** The id of the rule each question of `request` asks about, in question order. */
function ruleIdsOf(request: DecisionRequest): readonly string[] {
  const state: unknown = JSON.parse(request.state);
  const { rules } = Schema.decodeUnknownSync(StateRules)(state);
  return rules.map((rule) => rule.id);
}

/** The part of a request's state that names its rules. */
const StateRules = Schema.Struct({
  rules: Schema.Array(Schema.Struct({ id: Schema.String })),
});

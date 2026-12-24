/** @file Typed questions and answers, with transport and response validation for Jev. */

import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
} from "@effect/platform";
import {
  Data,
  Effect,
  Record as Records,
  type Redacted,
  Schedule,
  Schema,
  Stream,
} from "effect";

interface BooleanQuestion {
  readonly type: "boolean";
  readonly instructions: string;
}

interface ChoiceQuestion<Key extends string = string> {
  readonly type: "choice";
  readonly instructions: string;

  /** Maps each option’s key to its text. */
  readonly options: Record<Key, string>;
}

type Question = BooleanQuestion | ChoiceQuestion;

interface BooleanAnswer {
  /** Probability of yes, from 0 to 1. */
  readonly probability: number;
}

interface ChoiceAnswer<Key extends string = string> {
  /** The key of the chosen option. */
  readonly value: Key;

  /** Maps each option’s key to its probability. */
  readonly probabilities: Record<Key, number>;
}

/** The kind of answer a question gets. */
type Answer<Q extends Question> =
  Q extends ChoiceQuestion<infer Key> ? ChoiceAnswer<Key> : BooleanAnswer;

/** A provider assesses JSON data supplied by its caller. */
export type FieldValue =
  | string
  | number
  | boolean
  | readonly FieldValue[]
  | { readonly [name: string]: FieldValue };

/** Ask for the probability of a yes answer. */
export function boolean(input: { instructions: string }): BooleanQuestion {
  return { ...input, type: "boolean" };
}

/** Preserve the option names in both the selected value and the probability map. */
export function choice<Key extends string>(input: {
  instructions: string;
  options: Record<Key, string>;
}): ChoiceQuestion<Key> {
  return { ...input, type: "choice" };
}

/** Jev receives JSON state and one set of criteria per question. */
export interface DecisionRequest {
  readonly state: string;
  readonly questions: Readonly<
    Record<
      string,
      {
        readonly type: "choice";
        readonly instructions: string;
        readonly criteria: Readonly<Record<string, string>>;
      }
    >
  >;
}

/**
 * The provider's response: for each question, the choice it made and the
 * probability it gave each choice. Other fields in the response are ignored.
 */
const decisionResponse = Schema.Struct({
  answers: Schema.Record({
    key: Schema.NonEmptyTrimmedString,
    value: Schema.Struct({
      choice: Schema.NonEmptyTrimmedString,
      probabilities: Schema.Record({
        key: Schema.NonEmptyTrimmedString,
        value: Schema.Number.pipe(Schema.between(0, 1)),
      }),
    }),
  }),
});
/**
 * A decoded provider response.
 * @useDeclaredType
 */
export type DecisionResponse = typeof decisionResponse.Type;

/** The provider gave no usable answer. `transient` is true when sending the request again might succeed. */
export class DecisionProviderError extends Data.TaggedError(
  "DecisionProviderError",
)<{ readonly transient: boolean }> {}

/** The transport returns one response for all questions in the request. */
export interface DecisionClient {
  readonly timeoutMilliseconds: number;
  readonly answer: (
    request: DecisionRequest,
  ) => Effect.Effect<DecisionResponse, DecisionProviderError>;
}

/** Batches independent questions about the same state into one request. */
export function makeDecisionProvider(client: DecisionClient) {
  /** Returns each question’s answer under the question’s name. */
  function answer<Q extends Record<string, Question>>(input: {
    state: Record<string, FieldValue>;
    questions: Q;
  }): Effect.Effect<{ [K in keyof Q]: Answer<Q[K]> }, DecisionProviderError> {
    const noAnswer = new DecisionProviderError({ transient: false });
    const questions = Records.map(input.questions, (question: Question) => ({
      type: "choice" as const,
      instructions: question.instructions,
      criteria:
        question.type === "choice"
          ? question.options
          : { yes: "Yes", no: "No" },
    }));
    const request = { state: JSON.stringify(input.state), questions };
    return Effect.suspend(() => client.answer(request)).pipe(
      Effect.retry({
        times: 2,
        schedule: Schedule.exponential("250 millis"),
        while: (error) => error.transient,
      }),
      Effect.timeoutFail({
        duration: client.timeoutMilliseconds,
        onTimeout: () => noAnswer,
      }),
      Effect.flatMap(({ answers }) => {
        const results = Records.map(
          input.questions,
          (question: Question, id) => {
            const result = answers[id];
            if (
              result === undefined ||
              !Object.hasOwn(questions[id]?.criteria ?? {}, result.choice)
            ) {
              return undefined;
            }
            if (question.type === "choice") {
              return {
                value: result.choice,
                probabilities: result.probabilities,
              };
            }
            const probability = result.probabilities.yes;
            return probability === undefined ? undefined : { probability };
          },
        );
        return complete(input.questions, results)
          ? Effect.succeed(results)
          : Effect.fail(noAnswer);
      }),
    );
  }
  return { answer };
}

/** The caller supplies the state and chooses the questions for each batch. */
export type DecisionProvider = ReturnType<typeof makeDecisionProvider>;

const jevUrl = "https://api.typesafe.ai/v1/systemone";
/** The largest response body that is read, in bytes. */
const maximumResponseBytes = 1_048_576;
/**
 * Makes the Jev provider from the settings. The API key is sent as a bearer
 * token.
 *
 * Redirects are refused so the key is never sent to another host, and no
 * failure contains the key. A request that gets no response, a rate limit
 * (429) and a server error (5xx) are transient. A response over one megabyte
 * fails and is not retried.
 */
export function jevClient(
  apiKey: Redacted.Redacted,
  setting: { readonly model: string; readonly timeoutMilliseconds: number },
): DecisionClient {
  const fail = (transient: boolean) =>
    Effect.fail(new DecisionProviderError({ transient }));
  const answer = Effect.fn("Jev.answer")(function* (request: DecisionRequest) {
    const client = yield* HttpClient.HttpClient;
    const response = yield* HttpClientRequest.post(jevUrl).pipe(
      HttpClientRequest.bearerToken(apiKey),
      HttpClientRequest.bodyJson({ model: setting.model, ...request }),
      Effect.orDie,
      Effect.flatMap(client.execute),
      Effect.catchAll(() => fail(true)),
    );
    const decoder = new TextDecoder();
    const body = yield* response.stream.pipe(
      Stream.runFoldEffect({ bytes: 0, text: "" }, (current, chunk) => {
        const bytes = current.bytes + chunk.byteLength;
        return bytes > maximumResponseBytes
          ? fail(false)
          : Effect.succeed({
              bytes,
              text: current.text + decoder.decode(chunk, { stream: true }),
            });
      }),
      Effect.map((current) => current.text + decoder.decode()),
      Effect.catchTag("ResponseError", (error) =>
        error.reason === "EmptyBody" ? Effect.succeed("") : fail(true),
      ),
    );
    if (response.status < 200 || response.status >= 300) {
      return yield* fail(response.status === 429 || response.status >= 500);
    }
    return yield* Schema.decodeUnknown(Schema.parseJson(decisionResponse))(
      body,
    ).pipe(Effect.catchAll(() => fail(false)));
  });
  return {
    timeoutMilliseconds: setting.timeoutMilliseconds,
    answer: (request) =>
      answer(request).pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.RequestInit, {
          redirect: "error",
        }),
      ),
  };
}

/** A missing answer or probability invalidates the whole batch. */
function complete<Q extends Record<string, Question>>(
  questions: Q,
  results: Record<string, Answer<Question> | undefined>,
): results is { [K in keyof Q]: Answer<Q[K]> } {
  return Object.entries(questions).every(([id, question]) => {
    const result = results[id];
    if (result === undefined) {
      return false;
    }
    return question.type === "boolean"
      ? "probability" in result
      : "probabilities" in result &&
          Object.keys(question.options).every((key) =>
            Object.hasOwn(result.probabilities, key),
          );
  });
}

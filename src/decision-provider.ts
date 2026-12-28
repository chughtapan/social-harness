/** @file Sends multiple-choice questions to Jev and validates the answers. */

import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpClientResponse,
} from "@effect/platform";
import {
  Config,
  Data,
  Effect,
  Option,
  Record as Records,
  type Redacted,
  Schedule,
  Schema,
  Stream,
} from "effect";
import { SK as takeSecond } from "effect/Function";

const JEV_URL = "https://api.typesafe.ai/v1/systemone";

// Ignore extra response fields so Jev can extend its response.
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
/** Each answer names one choice and assigns a probability to each option. */
export type DecisionResponse = typeof decisionResponse.Type;

const decodeResponse = Schema.decodeUnknown(Schema.parseJson(decisionResponse));

const MAXIMUM_RESPONSE_BYTES = 1_048_576;

const MODEL = Config.nonEmptyString("SHARNESS_DECISION_PROVIDER_MODEL");

const decisionProviderEnvironment = Config.all({
  /** Set the model to enable Jev. Omit it to ignore the other provider settings. */
  SHARNESS_DECISION_PROVIDER_MODEL: MODEL,
  /** Required when you set `SHARNESS_DECISION_PROVIDER_MODEL`. */
  SHARNESS_DECISION_PROVIDER_KEY: Config.redacted(
    Config.nonEmptyString("SHARNESS_DECISION_PROVIDER_KEY"),
  ),
  /**
   * Choose a threshold from 0.5 to 1. The firewall blocks the message if the
   * probability of any chosen option falls below it. The default is 0.8.
   */
  SHARNESS_DECISION_PROVIDER_MINIMUM_PROBABILITY: Config.number(
    "SHARNESS_DECISION_PROVIDER_MINIMUM_PROBABILITY",
  ).pipe(
    Config.validate({
      message: "Expected a number from 0.5 to 1",
      validation: (probability) => probability >= 0.5 && probability <= 1,
    }),
    Config.withDefault(0.8),
  ),
  /**
   * The timeout covers one batch of questions, including retries. Time spent
   * waiting for a firewall concurrency slot does not count. Set a positive
   * integer in milliseconds. The default is 15000.
   */
  SHARNESS_DECISION_PROVIDER_TIMEOUT_MILLISECONDS: Config.integer(
    "SHARNESS_DECISION_PROVIDER_TIMEOUT_MILLISECONDS",
  ).pipe(
    Config.validate({
      message: "Expected a positive integer",
      validation: (milliseconds) => milliseconds > 0,
    }),
    Config.withDefault(15_000),
  ),
  /** Limit concurrent field checks across messages to an integer from 1 to 32. The default is 8. */
  SHARNESS_DECISION_PROVIDER_MAXIMUM_CONCURRENT_CHECKS: Config.integer(
    "SHARNESS_DECISION_PROVIDER_MAXIMUM_CONCURRENT_CHECKS",
  ).pipe(
    Config.validate({
      message: "Expected an integer from 1 to 32",
      validation: (checks) => checks >= 1 && checks <= 32,
    }),
    Config.withDefault(8),
  ),
});

/**
 * Without a provider, the firewall blocks messages that include a string,
 * list or record field with a description.
 *
 * @category Decision provider variables
 */
type DecisionProviderVariables = Config.Config.Success<
  typeof decisionProviderEnvironment
>;

/** The firewall applies these limits when it asks the provider about a message. */
export interface DecisionConfig {
  readonly provider: DecisionProvider;
  /** Treat answers below this probability as uncertain. */
  readonly minimumProbability: number;
  /** The firewall shares this limit across messages and fields. */
  readonly maximumConcurrentChecks: number;
}

/**
 * Without a model, the server skips the remaining provider settings and returns
 * `undefined`.
 */
export const decisionConfig = Effect.gen(function* () {
  const model = yield* Config.option(MODEL);
  if (Option.isNone(model)) {
    return undefined;
  }
  const variables: DecisionProviderVariables =
    yield* decisionProviderEnvironment;
  const client = jevClient(variables.SHARNESS_DECISION_PROVIDER_KEY, {
    model: variables.SHARNESS_DECISION_PROVIDER_MODEL,
    timeoutMilliseconds:
      variables.SHARNESS_DECISION_PROVIDER_TIMEOUT_MILLISECONDS,
  });
  const config: DecisionConfig = {
    provider: makeDecisionProvider(client),
    minimumProbability:
      variables.SHARNESS_DECISION_PROVIDER_MINIMUM_PROBABILITY,
    maximumConcurrentChecks:
      variables.SHARNESS_DECISION_PROVIDER_MAXIMUM_CONCURRENT_CHECKS,
  };
  return config;
}).pipe(Effect.withSpan("decisionConfig"));

/**
 * The provider answers multiple-choice questions about the data in `state`.
 *
 * @category Questions and answers
 */
export interface DecisionProvider {
  /** Returns each question’s answer under the question’s name. */
  answer<Q extends Record<string, ChoiceQuestion>>(input: {
    state: Record<string, JsonValue>;
    questions: Q;
  }): Effect.Effect<{ [K in keyof Q]: Answer<Q[K]> }, DecisionProviderError>;
}

/**
 * Batches questions about one state and retries transient failures up to twice.
 */
export function makeDecisionProvider(client: DecisionClient): DecisionProvider {
  return {
    answer: ({ state, questions }) => answerQuestions(client, state, questions),
  };
}

/** The timeout covers all attempts to answer one batch of questions. */
export interface DecisionClient {
  readonly timeoutMilliseconds: number;
  readonly answer: (
    request: DecisionRequest,
  ) => Effect.Effect<DecisionResponse, DecisionProviderError>;
}

/**
 * Jev receives the API key as a bearer token. The client refuses redirects
 * and keeps the key out of errors. It treats network failures, HTTP 429
 * and 5xx responses as transient. Responses over 1 MiB fail without retry.
 */
export function jevClient(
  apiKey: Redacted.Redacted,
  { model, timeoutMilliseconds }: JevConfig,
): DecisionClient {
  return {
    timeoutMilliseconds,
    answer: (request) =>
      askJev(apiKey, model, request).pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.RequestInit, {
          redirect: "error",
        }),
      ),
  };
}

interface JevConfig {
  readonly model: string;
  readonly timeoutMilliseconds: number;
}

/** @category Questions and answers */
interface ChoiceQuestion<Key extends string = string> {
  readonly type: "choice";
  readonly instructions: string;

  /** Maps each option’s key to its text. */
  readonly options: Record<Key, string>;
}

/**
 * Each answer uses the option keys from its question.
 *
 * @category Questions and answers
 */
type Answer<Q extends ChoiceQuestion> =
  Q extends ChoiceQuestion<infer Key> ? ChoiceAnswer<Key> : never;

/** @category Questions and answers */
interface ChoiceAnswer<Key extends string = string> {
  /** The key of the chosen option. */
  readonly value: Key;

  /** Maps each option’s key to its probability. */
  readonly probabilities: Record<Key, number>;
}

/**
 * The provider uses this data as the shared context for all questions.
 *
 * @category Questions and answers
 */
export type JsonValue =
  | string
  | number
  | boolean
  | readonly JsonValue[]
  | { readonly [name: string]: JsonValue };

/**
 * The provider gave no usable answer. When `transient` is true, a retry may succeed.
 *
 * @category Questions and answers
 */
export class DecisionProviderError extends Data.TaggedError(
  "DecisionProviderError",
)<{ readonly transient: boolean }> {}

/** Jev takes the state as a JSON string and each question’s options as criteria. */
export interface DecisionRequest {
  readonly state: string;
  readonly questions: Readonly<Record<string, RequestQuestion>>;
}

interface RequestQuestion {
  readonly type: "choice";
  readonly instructions: string;
  readonly criteria: Readonly<Record<string, string>>;
}

function answerQuestions<Q extends Record<string, ChoiceQuestion>>(
  client: DecisionClient,
  state: Record<string, JsonValue>,
  questions: Q,
) {
  return Effect.gen(function* () {
    const request: DecisionRequest = {
      state: JSON.stringify(state),
      questions: Records.map(questions, requestQuestion),
    };
    const response = yield* Effect.suspend(() => client.answer(request)).pipe(
      Effect.retry({
        times: 2,
        schedule: Schedule.exponential("250 millis"),
        while: (error) => error.transient,
      }),
      Effect.timeoutFail({
        duration: client.timeoutMilliseconds,
        onTimeout: () => new DecisionProviderError({ transient: false }),
      }),
    );
    const answers = Records.map(questions, ({ options }: ChoiceQuestion, id) =>
      choiceAnswer(options, response.answers[id]),
    );
    if (!isComplete(questions, answers)) {
      return yield* new DecisionProviderError({ transient: false });
    }
    return answers;
  });
}

function requestQuestion(question: ChoiceQuestion): RequestQuestion {
  const { type, instructions, options } = question;
  return { type, instructions, criteria: options };
}

function choiceAnswer(
  options: ChoiceQuestion["options"],
  answer?: ResponseAnswer,
): ChoiceAnswer | undefined {
  if (answer === undefined || !Object.hasOwn(options, answer.choice)) {
    return undefined;
  }
  const probabilities = Records.intersection(
    options,
    answer.probabilities,
    takeSecond,
  );
  return { value: answer.choice, probabilities };
}

type ResponseAnswer = DecisionResponse["answers"][string];

/** A missing answer or probability invalidates the whole batch. */
function isComplete<Q extends Record<string, ChoiceQuestion>>(
  questions: Q,
  answers: Record<string, ChoiceAnswer | undefined>,
): answers is { [K in keyof Q]: Answer<Q[K]> } {
  for (const [id, question] of Object.entries(questions)) {
    const answer = answers[id];
    if (answer === undefined) {
      return false;
    }
    const optionKeys = Object.keys(question.options);
    const hasEveryProbability = optionKeys.every((key) =>
      Object.hasOwn(answer.probabilities, key),
    );
    if (!hasEveryProbability) {
      return false;
    }
  }
  return true;
}

const askJev = Effect.fn("Jev.answer")(function* (
  apiKey: Redacted.Redacted,
  model: string,
  request: DecisionRequest,
) {
  const client = yield* HttpClient.HttpClient;
  const emptyPost = HttpClientRequest.post(JEV_URL);
  const authorizedPost = HttpClientRequest.bearerToken(emptyPost, apiKey);
  const encodingBody = HttpClientRequest.bodyJson(authorizedPost, {
    model,
    ...request,
  });
  const post = yield* Effect.orDie(encodingBody);
  const response = yield* Effect.catchAll(
    client.execute(post),
    () => new DecisionProviderError({ transient: true }),
  );
  const body = yield* readBody(response);

  const { status } = response;
  if (status < 200 || status >= 300) {
    const transient = status === 429 || status >= 500;
    return yield* new DecisionProviderError({ transient });
  }
  return yield* Effect.catchAll(
    decodeResponse(body),
    () => new DecisionProviderError({ transient: false }),
  );
});

function readBody(response: HttpClientResponse.HttpClientResponse) {
  return Effect.gen(function* () {
    const decoder = new TextDecoder();
    let bytes = 0;
    let text = "";
    function readChunk(chunk: Uint8Array) {
      return Effect.gen(function* () {
        bytes += chunk.byteLength;
        if (bytes > MAXIMUM_RESPONSE_BYTES) {
          return yield* new DecisionProviderError({ transient: false });
        }
        text += decoder.decode(chunk, { stream: true });
      });
    }
    const reading = Stream.runForEach(response.stream, readChunk);
    yield* Effect.catchTag(reading, "ResponseError", (error) =>
      error.reason === "EmptyBody"
        ? Effect.void
        : new DecisionProviderError({ transient: true }),
    );
    return text + decoder.decode();
  });
}

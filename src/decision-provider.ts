/** @file Typed questions and answers, with transport and response validation for Jev. */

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
 */
export type DecisionResponse = typeof decisionResponse.Type;

const decodeResponse = Schema.decodeUnknown(Schema.parseJson(decisionResponse));

/** The largest response body that is read, in bytes. */
const MAXIMUM_RESPONSE_BYTES = 1_048_576;

const MODEL = Config.nonEmptyString("SHARNESS_DECISION_PROVIDER_MODEL");

const decisionProviderEnvironment = Config.all({
  /** The model to use at Jev, the one provider supported. Setting it turns the provider on. */
  SHARNESS_DECISION_PROVIDER_MODEL: MODEL,
  /** The provider's API key. */
  SHARNESS_DECISION_PROVIDER_KEY: Config.redacted(
    Config.nonEmptyString("SHARNESS_DECISION_PROVIDER_KEY"),
  ),
  /** From 0.5 to 1, default 0.8. The firewall blocks a message when the provider's answer is below it. */
  SHARNESS_DECISION_PROVIDER_MINIMUM_PROBABILITY: Config.number(
    "SHARNESS_DECISION_PROVIDER_MINIMUM_PROBABILITY",
  ).pipe(
    Config.validate({
      message: "Expected a number from 0.5 to 1",
      validation: (probability) => probability >= 0.5 && probability <= 1,
    }),
    Config.withDefault(0.8),
  ),
  /** Default 15000. The time all of one check's requests may take together. */
  SHARNESS_DECISION_PROVIDER_TIMEOUT_MILLISECONDS: Config.integer(
    "SHARNESS_DECISION_PROVIDER_TIMEOUT_MILLISECONDS",
  ).pipe(
    Config.validate({
      message: "Expected a positive integer",
      validation: (milliseconds) => milliseconds > 0,
    }),
    Config.withDefault(15_000),
  ),
  /** From 1 to 32, default 4. How many checks may ask the provider at once. */
  SHARNESS_DECISION_PROVIDER_MAXIMUM_CONCURRENT_CHECKS: Config.integer(
    "SHARNESS_DECISION_PROVIDER_MAXIMUM_CONCURRENT_CHECKS",
  ).pipe(
    Config.validate({
      message: "Expected an integer from 1 to 32",
      validation: (checks) => checks >= 1 && checks <= 32,
    }),
    Config.withDefault(4),
  ),
});

/**
 * The provider that judges the fields a norm describes. Without it, the
 * server blocks a message that includes a described string, list or record field.
 *
 * @category Decision provider variables
 */
type DecisionProviderVariables = Config.Config.Success<
  typeof decisionProviderEnvironment
>;

/** A decision provider with the limits on its use. */
export interface DecisionConfig {
  readonly provider: DecisionProvider;
  /** An answer below this probability is not relied on. */
  readonly minimumProbability: number;
  /** How many checks may ask the provider at once. */
  readonly maximumConcurrentChecks: number;
}

/**
 * Reads the decision provider variables and makes the provider they name.
 * Returns nothing if no model is set. Fails with the variables that are
 * missing or invalid.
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
 * The decision provider answers multiple-choice questions using `state`, the data the caller supplies for assessment.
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

/** Batches independent questions about the same state into one request. Sends the request up to twice more after a transient failure. */
export function makeDecisionProvider(client: DecisionClient): DecisionProvider {
  return {
    answer: ({ state, questions }) => answerQuestions(client, state, questions),
  };
}

/** The transport returns one response for all questions in the request. */
export interface DecisionClient {
  readonly timeoutMilliseconds: number;
  readonly answer: (
    request: DecisionRequest,
  ) => Effect.Effect<DecisionResponse, DecisionProviderError>;
}

/**
 * Makes the Jev client from its configuration. The API key is sent as a bearer
 * token.
 *
 * Redirects are refused so the key is never sent to another host, and no
 * failure contains the key. A request that gets no response, a rate limit
 * (429) and a server error (5xx) are transient. A response over one megabyte
 * fails and is not retried.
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

/** The model that answers, and how long one answer may take with its retries. */
interface JevConfig {
  readonly model: string;
  readonly timeoutMilliseconds: number;
}

/**
 * Asks one question about each item, all in one request, and pairs each item
 * with its answer.
 */
export const askEach = Effect.fn("askEach")(function* <
  Item,
  Key extends string,
>(
  provider: DecisionProvider,
  state: Record<string, JsonValue>,
  items: readonly Item[],
  questionFor: (item: Item) => ChoiceQuestion<Key>,
) {
  const questions = Object.fromEntries(
    items.map((item, index) => [questionName(index), questionFor(item)]),
  );
  const answers = yield* provider.answer({ state, questions });
  const answered: Array<readonly [Item, ChoiceAnswer<Key>]> = [];
  for (const [index, item] of items.entries()) {
    const answer = answers[questionName(index)];
    if (answer === undefined) {
      return yield* new DecisionProviderError({ transient: false });
    }
    answered.push([item, answer]);
  }
  return answered;
});

/**
 * The option the provider chose, if its answer can be relied on: the option's
 * probability is at least `minimumProbability` and no other option is
 * likelier.
 */
export function confidentChoice<Key extends string>(
  { value, probabilities }: ChoiceAnswer<Key>,
  minimumProbability: number,
) {
  const probability = probabilities[value];
  const others: readonly number[] = Object.values(probabilities);
  const anotherIsLikelier = others.some((other) => other > probability);
  return probability < minimumProbability || anotherIsLikelier
    ? undefined
    : value;
}

function questionName(index: number) {
  return `q${index}`;
}

/** @category Questions and answers */
interface ChoiceQuestion<Key extends string = string> {
  readonly type: "choice";
  readonly instructions: string;

  /** Maps each option’s key to its text. */
  readonly options: Record<Key, string>;
}

/**
 * The answer to a question, whose keys are those of the question’s options.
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
 * A provider assesses JSON data supplied by its caller.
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
 * The provider gave no usable answer. `transient` is true when sending the request again might succeed.
 *
 * @category Questions and answers
 */
export class DecisionProviderError extends Data.TaggedError(
  "DecisionProviderError",
)<{ readonly transient: boolean }> {}

/** Jev receives JSON state and one set of criteria per question. */
export interface DecisionRequest {
  readonly state: string;
  readonly questions: Readonly<Record<string, RequestQuestion>>;
}

/** A question as Jev receives it, with its options as criteria. */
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

/** The provider's answer to a question with these options, or nothing if it chose none of them. */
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

/** The provider's answer to one question, before it is checked against the options. */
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

/** Reads the body as text, and fails once it passes the largest size. */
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

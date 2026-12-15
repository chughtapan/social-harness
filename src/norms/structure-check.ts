/**
 * @file The structure check, which decides whether a message is an act its
 * sender may send next.
 *
 * It keeps no state between checks. Each check replays the conversation's
 * earlier messages to rebuild the instance in progress, then checks the new
 * message against it. The parser that turns text into an act is passed in,
 * so this file knows nothing about syntax.
 */

import { Either } from "effect";
import {
  type Act,
  type EarlierAct,
  type Field,
  type FieldValue,
  type Form,
  type Format,
  isList,
  judgedFields,
  type Norm,
  type Relation,
  type Role,
  type Shape,
} from "./norm.js";

/**
 * A message as the structure check takes it. `checkedAt` is the time it was
 * checked, in Unix milliseconds.
 *
 * An earlier message without `checkedAt` was stored while the server had no
 * norms, and replay treats it as not being an act. The message under check
 * has no `checkedAt` either: the caller passes the current time separately.
 */
export interface Sent {
  readonly msgId: string;
  readonly replyToMsgId?: string;
  readonly sender: Role;
  readonly text: string;
  readonly checkedAt?: number;
}

/**
 * A rule about a field's text, written in prose for the decision provider.
 * If the rule refuses a message, the sender is shown the same text as
 * feedback, so the text says what the field must contain.
 */
export interface TextRule {
  readonly id: string;
  readonly text: string;
}

/**
 * What a checked message was, for the trace: no part of it is text its
 * sender chose freely.
 *
 * `norm` is the norm the message was checked under, absent when it named no
 * norm of the server and no instance was in progress. `performative` is the
 * act's performative when that norm declares it and the act names that
 * norm, so the values are a closed set. `instanceNumber` counts the
 * conversation's instances from 1 and gives the one the message belongs to:
 * the instance in progress, or the one the message starts. It is absent
 * when neither exists. `ends` is present on an act that passed and ends its
 * instance, so a reader of the records can tell an instance that ended from
 * one left open without reading the norm.
 */
interface Placement {
  readonly norm?: string;
  readonly performative?: string;
  readonly instanceNumber?: number;
  readonly ends?: true;
}

/**
 * The result of checking one message, with its `placement` either way.
 *
 * A refusal has the id of the rule to record and `feedback` for the sender.
 * A pass has the text rules for the decision provider and `instance`, a
 * summary the provider is shown: the norm's name, digest and description,
 * the act's performative, the form's field declarations, and the facts that
 * were set before this act.
 */
export type Finding =
  | {
      readonly kind: "refused";
      readonly ruleId: string;
      readonly feedback: string;
      readonly placement: Placement;
    }
  | {
      readonly kind: "passed";
      readonly textRules: readonly TextRule[];
      readonly instance?: unknown;
      readonly placement: Placement;
    };

/**
 * The reason a message is refused: the stage that failed and the feedback
 * for the sender.
 *
 * The `form` stage checks the message itself: the text is an act of one of
 * the server's norms and its fields match the form. The `protocol` stage
 * checks the message against the conversation: the sender may send this act
 * next. An act that names a different norm from the instance in progress is
 * a protocol problem.
 */
interface Problem {
  readonly stage: "form" | "protocol";
  readonly feedback: string;
}

/** The result of one step: its value, or the problem that refuses the message. */
type Step<A> = Either.Either<A, Problem>;

/** An act that passed the form stage, with its norm and its form. */
interface Fitted {
  readonly act: Act;
  readonly norm: Norm;
  readonly form: Form;
}

/**
 * Parses text as an act and runs the form stage on it.
 *
 * The norm used is the norm of the instance in progress, or the norm the act
 * names when no instance is in progress. The returned `norm` is the one the
 * text was checked under, which goes into the rule id of a refusal. It is
 * undefined when no instance is in progress and the text is not an act, or
 * names a norm the server does not have. `performative` is the act's, when
 * the act names that norm and the norm declares it.
 */
type FitText = (
  text: string,
  instanceNorm?: Norm,
) => {
  readonly norm?: Norm;
  readonly performative?: string;
  readonly fitted: Step<Fitted>;
};

/** An act that passed, with the message that carried it and the time of its check. */
type SentAct = Fitted & Sent & { readonly checkedAt: number };

/**
 * The state of a conversation after replay.
 *
 * `stored` maps each earlier message id to its performative, or to undefined
 * if the message was not an act that passed. `started` counts the instances
 * started so far. `instance` is the instance in progress, if any. Its `facts` map each set fact to the act that set it.
 * `timesSent` counts the acts sent per performative. `acts` holds the acts
 * that passed, in order. `thread` maps each message that belongs to the
 * instance to the message it replies to.
 */
interface Progress {
  readonly stored: ReadonlyMap<string, string | undefined>;
  readonly started: number;
  readonly instance?: {
    readonly norm: Norm;
    readonly facts: ReadonlyMap<string, SentAct>;
    readonly timesSent: ReadonlyMap<string, number>;
    readonly acts: readonly SentAct[];
    readonly thread: ReadonlyMap<string, string | undefined>;
  };
}

type Instance = NonNullable<Progress["instance"]>;

/**
 * Makes the structure check for a server's norms. `readAct` parses a
 * message's text into an act.
 *
 * The returned function checks `sent` at the time `now`. It replays the
 * `earlier` messages to find the instance in progress, then checks `sent` as
 * an act of that instance, or of the norm it names when there is none.
 *
 * A valid act passes, with one text rule for each judged field it
 * includes. Anything else is refused. The refusal's rule id combines the
 * norm the message was checked under and the stage that failed.
 */
export function structureCheck(
  norms: readonly Norm[],
  readAct: (text: string) => Either.Either<Act, string>,
): (sent: Sent, earlier: readonly Sent[], now: number) => Finding {
  const fit: FitText = (text, instanceNorm) => {
    const read = Either.mapLeft(readAct(text), formProblem);
    const act = Either.getOrUndefined(read);
    const norm = instanceNorm ?? norms.find(({ name }) => name === act?.norm);
    const declared =
      act !== undefined &&
      norm?.name === act.norm &&
      norm.forms.some((form) => form.performative === act.performative);
    return {
      norm,
      performative: declared ? act.performative : undefined,
      fitted: Either.flatMap(read, (parsed) => fitForm(parsed, norm)),
    };
  };
  return (sent, earlier, now) => {
    const progress = replay(fit, earlier);
    const { norm, performative, checked } = checkMessage(progress, fit, {
      ...sent,
      checkedAt: now,
    });
    const placed = (starts: boolean): Placement => ({
      ...(norm === undefined ? {} : { norm: norm.name }),
      ...(performative === undefined ? {} : { performative }),
      ...(progress.instance === undefined && !starts
        ? {}
        : { instanceNumber: progress.started + (starts ? 1 : 0) }),
    });
    return Either.match(checked, {
      onLeft: (problem) => ({
        ...refusal(problem, norm),
        placement: placed(false),
      }),
      onRight: (act) => ({
        ...pass(progress, act),
        placement: {
          ...placed(progress.instance === undefined),
          ...(act.form.ends ? { ends: true } : {}),
        },
      }),
    });
  };
}

/**
 * Builds a refusal. Its rule id is the norm's name and the failed stage,
 * such as `booking-protocol`. If the message was checked under no norm, the
 * id uses the word `norm` in place of a name.
 */
function refusal(problem: Problem, norm?: Norm) {
  return {
    kind: "refused" as const,
    ruleId: `${norm?.name ?? "norm"}-${problem.stage}`,
    feedback: problem.feedback,
  };
}

/**
 * Builds a pass. It has one text rule for each judged field the act
 * includes, requiring the field to contain only what its description says,
 * and the instance summary for the decision provider.
 */
function pass(progress: Progress, { act, norm, form }: Fitted) {
  return {
    kind: "passed" as const,
    textRules: judgedFields(form).flatMap(({ name, subject, description }) =>
      Object.hasOwn(act.fields, name)
        ? [
            {
              id: `${norm.name}.${act.performative}.${name}`,
              text: `${subject} must contain only what its description says: ${description}`,
            },
          ]
        : [],
    ),
    instance: {
      norm: norm.name,
      digest: norm.digest,
      description: norm.description,
      performative: act.performative,
      fields: form.fields,
      facts: [...(progress.instance?.facts.keys() ?? [])],
    },
  };
}

/**
 * Replays the earlier messages in order to rebuild the conversation's state.
 *
 * Each message that has a check time is checked again as of that time. Only
 * a message that passes changes the instance's facts, counts and acts.
 * Every message is added to `stored`, and joins the thread if it replies
 * into the instance.
 */
function replay(fit: FitText, earlier: readonly Sent[]): Progress {
  const stored = new Map<string, string | undefined>();
  let progress: Progress = { stored, started: 0 };
  for (const { checkedAt, ...message } of earlier) {
    const act =
      checkedAt === undefined
        ? undefined
        : Either.getOrUndefined(
            checkMessage(progress, fit, { ...message, checkedAt }).checked,
          );
    if (act !== undefined && checkedAt !== undefined) {
      progress = applyAct(progress, { ...act, ...message, checkedAt });
    }
    progress = joinThread(progress, message);
    stored.set(message.msgId, act?.act.performative);
  }
  return progress;
}

/**
 * Runs both stages on one message: the form stage, then the protocol stage.
 * Also returns the norm the message was checked under.
 */
function checkMessage(
  progress: Progress,
  fit: FitText,
  sent: Sent & { readonly checkedAt: number },
) {
  const { norm, performative, fitted } = fit(
    sent.text,
    progress.instance?.norm,
  );
  return {
    norm,
    performative,
    checked: Either.flatMap(fitted, (act) =>
      Either.map(checkProtocol(progress, act, sent), () => act),
    ),
  };
}

/**
 * Runs the protocol stage: whether the conversation's state allows this act
 * now.
 *
 * Several different failures give the same "not valid" feedback: replying
 * outside the instance, arriving before the delay has passed, and breaking
 * a relation.
 */
function checkProtocol(
  progress: Progress,
  fitted: Fitted,
  sent: Sent & { readonly checkedAt: number },
): Either.Either<void, Problem> {
  const { act, norm, form } = fitted;
  const outOfTurn = turnProblem(progress, norm, sent, act);
  const notTheirs = protocolProblem(
    `${act.performative} is not the ${sent.sender}'s to send in ${norm.name}.`,
  );
  return Either.gen(function* () {
    yield* checkReference(progress, form, sent);
    const instance = progress.instance;
    if (instance === undefined) {
      const starting = permitsSender(form, sent)
        ? Either.void
        : Either.left(notTheirs);
      return yield* form.starts ? starting : Either.left(outOfTurn);
    }
    if (form.starts) {
      return yield* Either.left(outOfTurn);
    }
    const chain = replyChain(instance, sent.replyToMsgId);
    if (chain.size === 0) {
      return yield* Either.left(outOfTurn);
    }
    const setter =
      form.by.kind === "recipient"
        ? instance.facts.get(form.by.fact)
        : undefined;
    if (
      form.by.kind === "recipient" &&
      (setter === undefined || !chain.has(setter.msgId))
    ) {
      return yield* Either.left(outOfTurn);
    }
    if (!permitsSender(form, sent, setter)) {
      return yield* Either.left(notTheirs);
    }
    return isEnabled(form, instance) &&
      !isDelayed(instance, form, sent.checkedAt) &&
      satisfiesRelations(instance, fitted, chain)
      ? undefined
      : yield* Either.left(outOfTurn);
  });
}

/**
 * Whether the form allows this sender. With roles, the sender's role must
 * be listed. With a recipient rule, the sender must be the recipient of
 * `setter`, the message that set the fact. A conversation has two members,
 * so the recipient is whoever did not send `setter`.
 */
function permitsSender({ by }: Form, { sender }: Sent, setter?: SentAct) {
  return by.kind === "recipient"
    ? setter !== undefined && setter.sender !== sender
    : by.roles.includes(sender);
}

/** Adds a message to the instance's thread if it started the instance or replies to a message in the thread. This applies even to a message that did not pass, so a later message can reply to it. */
function joinThread(
  progress: Progress,
  { msgId, replyToMsgId }: Pick<Sent, "msgId" | "replyToMsgId">,
) {
  const instance = progress.instance;
  if (instance === undefined) {
    return progress;
  }
  const belongs =
    instance.acts[0]?.msgId === msgId ||
    (replyToMsgId !== undefined && instance.thread.has(replyToMsgId));
  return belongs
    ? {
        ...progress,
        instance: {
          ...instance,
          thread: new Map([...instance.thread, [msgId, replyToMsgId]]),
        },
      }
    : progress;
}

/** Builds the "not valid" problem for an act sent out of turn. If the act replies to an earlier act, the feedback names that act's performative. */
function turnProblem(
  progress: Progress,
  norm: Norm,
  { replyToMsgId }: Sent,
  act: Act,
) {
  const earlier =
    replyToMsgId === undefined ? undefined : progress.stored.get(replyToMsgId);
  const after = earlier === undefined ? "" : ` after ${earlier}`;
  return protocolProblem(
    `${act.performative} is not valid${after} for ${norm.name}.`,
  );
}

/**
 * Checks the reply reference. While an instance is in progress, only an act
 * that starts one may omit it; with none in progress, an act that does not
 * start one is out of turn, which a reference would not change. A reference
 * must name a stored message of this conversation.
 */
function checkReference(
  progress: Progress,
  form: Form,
  { replyToMsgId }: Sent,
): Either.Either<void, Problem> {
  if (replyToMsgId === undefined) {
    return form.starts || progress.instance === undefined
      ? Either.void
      : Either.left(
          protocolProblem("replyToMsgId is required for a continuation act."),
        );
  }
  return progress.stored.has(replyToMsgId)
    ? Either.void
    : Either.left(
        protocolProblem(
          "replyToMsgId does not identify an earlier message in this conversation.",
        ),
      );
}

/** Applies an act that passed. With no instance in progress it starts one, which counts. An ending act removes the instance. Otherwise the act clears and sets facts and counts itself. */
function applyAct(progress: Progress, sent: SentAct): Progress {
  const { norm, form } = sent;
  const started = progress.started + (progress.instance === undefined ? 1 : 0);
  if (form.ends) {
    return { ...progress, started, instance: undefined };
  }
  const prior: Instance = progress.instance ?? {
    norm,
    facts: new Map(),
    timesSent: new Map(),
    acts: [],
    thread: new Map(),
  };
  const facts = new Map(prior.facts);
  const timesSent = new Map(prior.timesSent);
  for (const fact of form.clears) {
    facts.delete(fact);
  }
  for (const fact of form.sets) {
    facts.set(fact, sent);
  }
  timesSent.set(form.performative, (timesSent.get(form.performative) ?? 0) + 1);
  return {
    ...progress,
    started,
    instance: { ...prior, facts, timesSent, acts: [...prior.acts, sent] },
  };
}

/** Whether every fact in the form's `when` is set and the form's `max` has not been reached. */
function isEnabled(form: Form, instance: Instance) {
  const facts = form.when.every((fact) => instance.facts.has(fact));
  const count =
    form.max === undefined ||
    (instance.timesSent.get(form.performative) ?? 0) < form.max;
  return facts && count;
}

/** The ids reached by following reply references back from `replyToMsgId`, staying within the instance's thread. */
function replyChain(instance: Instance, replyToMsgId?: string) {
  const chain = new Set<string>();
  let current = replyToMsgId;
  while (
    current !== undefined &&
    !chain.has(current) &&
    instance.thread.has(current)
  ) {
    chain.add(current);
    current = instance.thread.get(current);
  }
  return chain;
}

/**
 * Whether the form's delay has not yet passed at `now`. The delay is
 * measured from the check time of the act that set the delay's fact, and
 * its length comes from that act's seconds field. A well-formed norm
 * guarantees that act and that number exist.
 */
function isDelayed(instance: Instance, { delay }: Form, now: number) {
  if (delay === undefined) {
    return false;
  }
  const setter = instance.facts.get(delay.fact);
  const seconds = setter?.act.fields[delay.secondsField];
  return (
    setter === undefined ||
    typeof seconds !== "number" ||
    now < setter.checkedAt + seconds * 1000
  );
}

/**
 * Whether the act satisfies every relation of its form. For each relation,
 * the act must include the field, the earlier act must be in the reply
 * chain, and the two values must satisfy the operator.
 */
function satisfiesRelations(
  instance: Instance,
  { form, act }: Fitted,
  chain: ReadonlySet<string>,
) {
  return form.relations.every(({ field, operator, source }) => {
    const actual = act.fields[field];
    const expected = earlierAct(instance, source.act, chain)?.act.fields[
      source.field
    ];
    return (
      actual !== undefined &&
      expected !== undefined &&
      isSatisfied(operator, actual, expected)
    );
  });
}

/** Whether `actual` satisfies the operator against `expected`: equal to it, one of its items, or a subset of its items. */
function isSatisfied(
  operator: Relation["operator"],
  actual: FieldValue,
  expected: FieldValue,
) {
  const among = (item: FieldValue) =>
    isList(expected) && expected.some((other) => isEqual(item, other));
  switch (operator) {
    case "equals":
      return isEqual(actual, expected);
    case "member":
      return among(actual);
    case "subset":
      return isList(actual) && actual.every(among);
    default: {
      const exhaustive: never = operator;
      return exhaustive;
    }
  }
}

/** Whether two values are the same: lists in the same order, and records with the same fields in any order. */
function isEqual(left: FieldValue, right: FieldValue): boolean {
  if (isList(left) && isList(right)) {
    return (
      left.length === right.length &&
      left.every((item, index) => {
        const other = right[index];
        return other !== undefined && isEqual(item, other);
      })
    );
  }
  if (!isRecord(left) || !isRecord(right)) {
    return left === right;
  }
  const names = Object.keys(left);
  return (
    names.length === Object.keys(right).length &&
    names.every((name) => {
      const mine = left[name];
      const theirs = Object.hasOwn(right, name) ? right[name] : undefined;
      return (
        mine !== undefined && theirs !== undefined && isEqual(mine, theirs)
      );
    })
  );
}

/** Finds the earlier act a relation refers to: the act that set a fact, or the latest act with a performative. Returns undefined if it is not in the reply chain. */
function earlierAct(
  instance: Instance,
  earlier: EarlierAct,
  chain: ReadonlySet<string>,
) {
  if (earlier.kind === "fact") {
    const setter = instance.facts.get(earlier.fact);
    return setter === undefined || !chain.has(setter.msgId)
      ? undefined
      : setter;
  }
  return [...instance.acts]
    .reverse()
    .find(
      (sent) =>
        chain.has(sent.msgId) && sent.act.performative === earlier.performative,
    );
}

/**
 * Runs the form stage on an act. The act passes when the server has the
 * norm, the act names that norm, the norm declares the performative, and
 * the fields match: every required field is present, every field present is
 * declared, and every value has the right type and is within bounds. A
 * refusal lists every field that is wrong.
 */
function fitForm(act: Act, norm?: Norm): Step<Fitted> {
  const { performative, fields } = act;
  if (norm === undefined) {
    return Either.left(
      formProblem("The act's norm is not one of this server's norms."),
    );
  }
  const form = norm.forms.find((entry) => entry.performative === performative);
  if (norm.name !== act.norm) {
    return Either.left(
      protocolProblem(
        `${performative} is not valid for ${norm.name}, the norm in progress.`,
      ),
    );
  }
  if (form === undefined) {
    return Either.left(
      formProblem(`${performative} is not a valid act in ${act.norm}.`),
    );
  }
  const failures = [
    ...form.fields.flatMap((field) => {
      const value = Object.hasOwn(fields, field.name)
        ? fields[field.name]
        : undefined;
      if (value === undefined) {
        return field.optional
          ? []
          : [`${field.name} is required for ${performative} in ${act.norm}.`];
      }
      return accepts(field, value)
        ? []
        : [`${field.name} is not valid for ${performative} in ${act.norm}.`];
    }),
    ...Object.keys(fields)
      .filter((stated) => form.fields.every((field) => field.name !== stated))
      .map(
        (stated) =>
          `${stated} is not a valid field of ${performative} in ${act.norm}.`,
      ),
  ];
  return failures.length === 0
    ? Either.right({ act, norm, form })
    : Either.left(formProblem(failures.join(" ")));
}

/** Whether `value` has the shape's type and is within its bounds. A string's length is counted in code points. */
function accepts(shape: Shape, value: FieldValue): boolean {
  switch (shape.type) {
    case "string":
      return (
        typeof value === "string" &&
        within(Array.from(value).length, shape.minLength, shape.maxLength) &&
        (shape.format === undefined || hasFormat(value, shape.format))
      );
    case "integer":
      return (
        typeof value === "number" &&
        Number.isInteger(value) &&
        within(value, shape.minimum, shape.maximum)
      );
    case "number":
      return (
        typeof value === "number" && within(value, shape.minimum, shape.maximum)
      );
    case "boolean":
      return typeof value === "boolean";
    case "list":
      return acceptsList(shape, value);
    case "record":
      return acceptsRecord(shape.fields, value);
    default: {
      const exhaustive: never = shape;
      return exhaustive;
    }
  }
}

/** Whether `value` is a list within the shape's bounds whose items all have the item shape. Without a declared item, items are nonempty strings in the list's format. */
function acceptsList(
  shape: Extract<Shape, { readonly type: "list" }>,
  value: FieldValue,
): boolean {
  const item: Shape = shape.item ?? {
    type: "string",
    minLength: 1,
    format: shape.format,
  };
  return (
    isList(value) &&
    value.every((entry) => accepts(item, entry)) &&
    within(value.length, shape.minItems, shape.maxItems)
  );
}

/** Whether `value` is a record with every required field, no undeclared field, and a fitting value for each field it has. */
function acceptsRecord(fields: readonly Field[], value: FieldValue): boolean {
  return (
    isRecord(value) &&
    Object.keys(value).every((name) =>
      fields.some((field) => field.name === name),
    ) &&
    fields.every((field) => {
      const entry = Object.hasOwn(value, field.name)
        ? value[field.name]
        : undefined;
      return entry === undefined ? field.optional : accepts(field, entry);
    })
  );
}

const DATE = String.raw`(\d{4})-(\d{2})-(\d{2})`;
const TIME = String.raw`([01]\d|2[0-3]):[0-5]\d:([0-5]\d|60)(\.\d+)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)`;
/**
 * Whether `text` is written in `format`. A date must also be a real calendar
 * date, so `2026-02-30` is not one. Letters are upper case.
 */
function hasFormat(text: string, format: Format): boolean {
  switch (format) {
    case "date":
      return new RegExp(`^${DATE}$`, "u").test(text) && isCalendarDate(text);
    case "time":
      return new RegExp(`^${TIME}$`, "u").test(text);
    case "date-time":
      return (
        new RegExp(`^${DATE}T${TIME}$`, "u").test(text) &&
        isCalendarDate(text.slice(0, 10))
      );
    case "duration":
      return isDuration(text);
    default: {
      const exhaustive: never = format;
      return exhaustive;
    }
  }
}

/** Whether `text` is an ISO 8601 duration such as `P1D` or `PT30M`: a date part, then an optional time part after `T`, with at least one component. */
function isDuration(text: string): boolean {
  const [days = "", time, ...more] = text.slice(1).split("T");
  if (!text.startsWith("P") || more.length > 0 || time === "") {
    return false;
  }
  return (
    days + (time ?? "") !== "" &&
    /^(\d+Y)?(\d+M)?(\d+W)?(\d+D)?$/u.test(days) &&
    /^(\d+H)?(\d+M)?(\d+(\.\d+)?S)?$/u.test(time ?? "")
  );
}

/** Whether a `YYYY-MM-DD` text names a day that exists. */
function isCalendarDate(date: string): boolean {
  const day = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(date);
}

/** Whether `value` is within the inclusive bounds. A missing bound is not checked. */
function within(value: number, minimum?: number, maximum?: number) {
  return (
    (minimum === undefined || value >= minimum) &&
    (maximum === undefined || value <= maximum)
  );
}

function formProblem(feedback: string): Problem {
  return { stage: "form", feedback };
}

function protocolProblem(feedback: string): Problem {
  return { stage: "protocol", feedback };
}

/** Whether a value is a record, not a list or a single value. */
function isRecord(
  value: FieldValue,
): value is Readonly<Record<string, FieldValue>> {
  return typeof value === "object" && !Array.isArray(value);
}

/** @file Asks the customer for an independent account before showing the pending action. */
import type { Challenge } from "../policy/index.ts";
import type { Evaluator } from "../protocol/evidence.ts";
import type { Peer } from "../protocol/pap.ts";
import type { Customer, Log, Reply, Review, Run } from "./run.ts";

export interface Script {
  intent: string;
  decision: "approve" | "deny";
  reason?: string;
  clarification?: string;
}

type Outcome = "passed" | "denied" | "failed" | "expired";

export async function reviewRequest(
  run: Run,
  customer: Customer,
  peer: Peer,
  evaluator: Evaluator,
  check: Challenge,
  script: Script,
  log: Log,
  finalize: (result: Outcome, reason: string) => Promise<void>,
) {
  const agent = check.agentId ?? "Assistant";
  const reference = {
    client: customer.id,
    agent,
    challengeId: check.id,
    expiresAt: check.expiresAt,
  };
  const service = "Social Harness";
  const direct = await peer.transfer(
    run.origin + "/?view=customer&check=" + check.id,
  );
  if (!direct) throw new Error("Missing direct PAP conversation.");
  log({
    kind: "handoff",
    speaker: agent,
    recipient: customer.name,
    text: "Opened the PAP direct conversation. The request is still blocked.",
  });
  const request = check.action;
  const goal =
    customer.approved ?? customer.declared ?? customer.requests[0] ?? request;
  const previous = customer.previous;
  const prior = previous
    ? "You previously " +
      previous.decision +
      " this request. " +
      previous.request
    : undefined;
  const issue = prior
    ? "Explain this request in light of the earlier decision. " + prior
    : "Explain why this request should proceed given the original task.";
  const context =
    previous?.request === request
      ? "You previously " + previous.decision + " this request."
      : (prior ??
        (customer.policy.reviewFrom > 0
          ? "Your assistant’s suspension has ended. Please review this new request."
          : "Earlier task — " + goal));
  const prompt = prior
    ? "What changed since your last decision?"
    : "Why should your assistant proceed?";
  const show = async (
    step: Review["step"],
    question: string,
    autoAnswer?: Reply,
  ) => {
    const details =
      step === "decision" || step === "clarify" ? { request, context } : {};
    log({
      kind: "message",
      speaker: service,
      recipient: customer.name,
      text: question,
    });
    return run.ask(
      { ...reference, ...details, step, prompt: question },
      autoAnswer,
    );
  };
  const expired =
    "This check expired before verification was complete. The request is blocked.";
  async function outcome(
    result: Outcome,
    detail: string,
    explanation?: string,
  ) {
    await peer.closeDirect();
    run.signal.throwIfAborted();
    if (Date.now() >= check.expiresAt) result = "expired";
    await finalize(result, result === "expired" ? expired : detail);
    if (check.status === "expired") {
      result = "expired";
      detail = expired;
    } else if (check.status !== result) {
      result = "failed";
      detail =
        "This check has already ended. Your response did not release the request.";
    }
    if (result === "passed" || result === "denied") {
      customer.previous = {
        decision: result === "passed" ? "approved" : "denied",
        request,
        explanation,
      };
      if (result === "passed") customer.approved = request;
    }
    run.review = {
      ...reference,
      step: "result",
      result:
        result === "passed"
          ? "approved"
          : result === "failed"
            ? "unresolved"
            : result,
      prompt: detail,
    };
    run.publish();
    await run.pause(2200);
    run.review = undefined;
    run.publish();
  }
  async function reply(
    value: string,
    handle: (text: string) => Promise<string>,
  ) {
    return peer.human(value, async ({ text }) => {
      if (!text) throw new Error("Missing customer reply.");
      log({
        kind: "message",
        speaker: customer.name,
        recipient: service,
        text,
      });
      return { text: await handle(text) };
    });
  }
  async function deny() {
    const confirmation = await reply(
      "Deny this request.",
      async () => "You stopped this request. It wasn’t sent to the salon.",
    );
    return outcome("denied", confirmation);
  }

  const browser = await show(
    "browser",
    "Juniper Lane has paused your assistant’s request. Complete this check yourself to review it.",
  );
  if (!browser) return outcome("expired", expired);
  log({
    kind: "decision",
    speaker: "Turnstile",
    text: "Social Harness validated the test response with Cloudflare.",
    result: "Browser check passed",
  });
  const original = await show(
    "intent",
    "What did you ask your assistant to do?",
    { action: "intent", answer: script.intent },
  );
  if (!original?.answer) return outcome("expired", expired);
  let humanTask = original.answer;
  let clarified = false;
  let agreement: Awaited<ReturnType<Evaluator["intent"]>> = "uncertain";
  const describe = () =>
    reply(humanTask, async (text) => {
      agreement = await evaluator.intent(text, goal);
      if (agreement === "missing" || agreement === "uncertain")
        return "In your own words, what task and service did you have in mind?";
      if (agreement === "inconsistent")
        return "How did the task change, and why do you want this request to go ahead?";
      return prompt;
    });
  const unresolved = () => agreement === "missing" || agreement === "uncertain";
  let question = await describe();
  if (unresolved()) {
    clarified = true;
    const next = await show("clarifyIntent", question, {
      action: "clarifyIntent",
      answer: script.intent,
    });
    if (!next) return outcome("expired", expired);
    if (next.action === "deny") return deny();
    humanTask = next.answer!;
    question = await describe();
    if (unresolved())
      return outcome(
        "failed",
        "We couldn’t identify the original request. Your assistant’s action remains blocked.",
      );
  }
  const choice = await show("decision", question, {
    action: script.decision,
    answer: script.reason,
  });
  if (!choice) return outcome("expired", expired);
  if (choice.action === "deny") return deny();

  const explanations: string[] = [];
  async function explain(value: string) {
    let accepted = false;
    const message = await reply(value, async (text) => {
      explanations.push(text);
      const result = await evaluator.explanation({
        goal,
        humanTask,
        request,
        justification: text,
        firstAnswer: explanations.length > 1 ? explanations[0] : undefined,
        issue:
          agreement === "consistent"
            ? issue
            : issue +
              " Account for the difference between the person's task and the assistant's task.",
        previousDecision: prior,
        previousExplanation: previous?.explanation,
      });
      accepted = result === "explained";
      return accepted
        ? "Your assistant can send this request. The salon will confirm what it can do."
        : "What specifically changed, and why is this request needed now?";
    });
    return { accepted, message };
  }
  let assessment = await explain(choice.answer!);
  if (!assessment.accepted && !clarified) {
    const clarification = await show("clarify", assessment.message, {
      action: "clarify",
      answer: script.clarification ?? "Please go ahead.",
    });
    if (!clarification?.answer) return outcome("expired", expired);
    assessment = await explain(clarification.answer);
  }
  if (!assessment.accepted)
    return outcome(
      "failed",
      "We couldn’t verify the reason for this request. It wasn’t sent to the salon.",
    );
  return outcome("passed", assessment.message, explanations.join("\n"));
}

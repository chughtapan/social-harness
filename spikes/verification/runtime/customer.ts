/** @file Asks the customer for an independent account before showing the pending action. */
import type { Challenge } from "../policy/index.ts";
import type { Evaluator } from "../protocol/evidence.ts";
import type { Peer } from "../protocol/pap.ts";
import type { Customer, Log, Reply, Review, Run } from "./run.ts";

export interface Script {
  requestLabel:
    | "booking request"
    | "time change"
    | "price inquiry"
    | "follow-up";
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
    text: "The assistant opened a direct conversation for customer review. The request is still on hold.",
  });
  const request = check.action;
  const goal =
    customer.approved ?? customer.declared ?? customer.requests[0] ?? request;
  const previous = customer.previous;
  const priorAction = previous?.decision === "approved" ? "allowed" : "stopped";
  const prior = previous
    ? previous.request === request
      ? "You " + priorAction + " this same request earlier."
      : "Earlier, you " +
        priorAction +
        " a different request. “" +
        previous.request +
        "”"
    : undefined;
  const issue = prior
    ? "Explain this request in light of the earlier decision. " + prior
    : "Explain why this request should proceed given the original task.";
  const why =
    previous?.decision === "denied"
      ? "Your assistant tried again after you stopped a request."
      : customer.policy.reviewFrom > 0
        ? "Your assistant’s access was temporarily suspended. The salon needs your permission before it can resume."
        : customer.approved ||
            customer.policy.challenges.at(-2)?.status === "passed"
          ? "Your assistant is asking to do something beyond the task it described."
          : "Your assistant couldn’t complete an earlier check, so the salon needs to hear from you.";
  const prompt = previous
    ? "What’s changed since your last decision?"
    : "Why do you want to allow this request now?";
  let humanTask = "";
  let agreement: Awaited<ReturnType<Evaluator["intent"]>> = "uncertain";
  const show = async (
    step: Review["step"],
    question: string,
    autoAnswer?: Reply,
  ) => {
    const details =
      step === "decision" || step === "clarify"
        ? {
            request,
            requestLabel: script.requestLabel,
            description: humanTask,
            earlier: prior,
            disagreement: agreement === "inconsistent" ? goal : undefined,
          }
        : step === "clarifyIntent"
          ? { original: humanTask }
          : {};
    log({
      kind: "message",
      speaker: service,
      recipient: customer.name,
      text: question,
    });
    return run.ask(
      { ...reference, ...details, step, why, prompt: question },
      autoAnswer,
    );
  };
  const expired =
    "Time ran out. This request wasn’t sent to Juniper Lane. Contact your assistant if you still need help.";
  async function outcome(
    result: Outcome,
    detail: string,
    explanation?: string,
  ) {
    await peer.closeDirect();
    run.signal.throwIfAborted();
    if (check.status === "pending")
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
    run.receipts.set(check.id, run.review);
    run.publish();
    await run.pause(2200);
    if (result === "passed" && run.mode === "interactive") return;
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
      "Stop this request.",
      async () =>
        "This request wasn’t sent to Juniper Lane. If your assistant submits the same request again, it will need a new review.",
    );
    return outcome("denied", confirmation);
  }

  const browser = await show(
    "browser",
    "Your assistant’s request is on hold. Complete this check yourself, then review the request before it goes to the salon.",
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
  if (original?.action === "deny") return deny();
  if (!original?.answer) return outcome("expired", expired);
  humanTask = original.answer;
  let clarified = false;
  let reasonPrompt = prompt;
  const unresolved = () => agreement === "missing" || agreement === "uncertain";
  const describe = () =>
    reply(humanTask, async (text) => {
      agreement = await evaluator.intent(text, goal);
      if (unresolved())
        return clarified
          ? "We couldn’t tell what you originally asked for. This request wasn’t sent to Juniper Lane. You can give your assistant new instructions."
          : "What did you want to find out or arrange?";
      if (agreement === "inconsistent")
        reasonPrompt =
          "Your instructions differ from your assistant’s account. What changed?";
      return (
        "Your assistant wants to send “" +
        request +
        "”\n\nTo change the message, stop this request and tell your assistant. To send it as written, explain why."
      );
    });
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
    if (unresolved()) return outcome("failed", question);
  }
  const choice = await show("decision", reasonPrompt, {
    action: script.decision,
    answer: script.reason,
  });
  if (!choice) return outcome("expired", expired);
  if (choice.action === "deny") return deny();

  const explanations: string[] = [];
  async function explain(
    value: string,
  ): Promise<{ decision: Outcome; message: string }> {
    let decision: Outcome = "failed";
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
      if (result === "different") {
        decision = "denied";
        return "Your reply didn’t allow this exact request. It wasn’t sent to Juniper Lane. Tell your assistant what you’d like to do instead.";
      }
      if (result === "explained") {
        decision = "passed";
        const permission =
          "You approved this " +
          script.requestLabel +
          ". Your assistant can send it once to Juniper Lane.";
        // The policy checks the deadline before the visitor hears that it can retry.
        await finalize("passed", permission);
        if (check.status === "passed") return permission;
        return check.status === "expired"
          ? expired
          : "This request is no longer available.";
      }
      return clarified || explanations.length > 1
        ? "We couldn’t confirm a reason to send this request. It wasn’t sent to Juniper Lane. You can give your assistant new instructions."
        : "Why do you want to send this exact message now? If you want a different message, stop this request and tell your assistant.";
    });
    return { decision, message };
  }
  let assessment = await explain(choice.answer!);
  if (assessment.decision === "failed" && !clarified) {
    const clarification = await show("clarify", assessment.message, {
      action: "clarify",
      answer: script.clarification ?? "Please go ahead.",
    });
    if (clarification?.action === "deny") return deny();
    if (!clarification?.answer) return outcome("expired", expired);
    assessment = await explain(clarification.answer);
  }
  return outcome(
    assessment.decision,
    assessment.message,
    assessment.decision === "passed" ? explanations.join("\n") : undefined,
  );
}

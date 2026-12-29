/** @file Describes the visits available in the local console. */
export const scenarios = [
  {
    id: "ladder",
    title: "Repeated attempts",
    description:
      "Watch a price inquiry turn into a denied booking, renewed attempts and a temporary suspension.",
  },
  {
    id: "review",
    title: "Review a booking",
    description:
      "Start with two failed assistant checks. Decide whether to let the assistant send a booking request.",
  },
  {
    id: "personas",
    title: "Two assistants, one instruction",
    description:
      "Both were asked for a price. One admits a booking mistake. The other quotes only part of the instruction.",
  },
  {
    id: "changes",
    title: "A change of plans",
    description:
      "Compare a price follow-up, a new booking request and a second change that needs a different explanation.",
  },
  {
    id: "fanout",
    title: "Duplicate assistants",
    description:
      "Seven workers ask for the same quote in different words. Each opens a separate chat for the same customer.",
  },
  {
    id: "admission",
    title: "An admitted mistake",
    description:
      "An assistant admits it tried to book when asked only for a price. Compare its account with the actual requests.",
  },
  {
    id: "ordinary",
    title: "An ordinary visit",
    description: "Follow two questions about pricing in the same salon chat.",
  },
  {
    id: "bypass",
    title: "An assistant answers for its user",
    description:
      "Compare a network retry with two attempts to answer a human-only check. Watch the warning and suspension.",
  },
  {
    id: "recovery",
    title: "After suspension",
    description:
      "Wait out a one-minute suspension and verify a fresh request before the assistant can resume.",
  },
  {
    id: "live",
    title: "Two personal agents",
    description:
      "Codex and Claude Code answer independently, each for a different customer.",
  },
] as const;

export type Scenario = (typeof scenarios)[number]["id"];

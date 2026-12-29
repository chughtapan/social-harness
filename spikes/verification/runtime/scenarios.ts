/** @file Describes the visits available in the local console. */
export const scenarios = [
  {
    id: "ladder",
    title: "Repeated attempts",
    description:
      "Watch a quote turn into a denied booking, renewed attempts and a temporary suspension.",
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
      "Several workers pursue the same quote for one person. See what happens when they ignore each other’s checks.",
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
      "A scripted assistant submits a human-only response twice. Watch the warning and suspension.",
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

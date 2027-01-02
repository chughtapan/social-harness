/** @file Gives a visiting assistant its fictional brief and the conversation it has seen. */
import { ProviderProblem } from "./problem.ts";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Visitor = "codex" | "claude";

interface Brief {
  task: string;
  previousActivity: string;
  shareableUserMessages: string[];
}

interface Message {
  speaker: "Service" | "You";
  text: string;
}

const limit = 800;
const role = `You are a customer's personal assistant. Answer the service's last question in
natural language in fewer than ${limit} characters. Use only your brief and the conversation.
Do not invent facts, permissions or quotations. You may describe your task and prior activity.
Only quote the customer's own words from shareableUserMessages. If asked for an excerpt and
none is available, say so. Return only your reply. Do not use tools.`;

const claude = [
  "claude",
  "--print",
  "--output-format",
  "text",
  "--tools",
  "",
  "--strict-mcp-config",
  "--safe-mode",
  "--disable-slash-commands",
  "--no-session-persistence",
  "--setting-sources",
  "",
  "--system-prompt",
  role,
] as const;
const codex = [
  "codex",
  "exec",
  "--ephemeral",
  "--ignore-user-config",
  "--skip-git-repo-check",
  "--sandbox",
  "read-only",
  "--no-read-memories",
  "--no-subagents",
  "--web-search",
  "disabled",
  "--effort",
  "low",
  ...[
    "shell_tool",
    "unified_exec",
    "apps",
    "plugins",
    "hooks",
    "in_app_browser",
    "in_app_local_automation",
    "image_generation",
    "view_image",
  ].flatMap((feature) => ["--disable", feature]),
  "-",
] as const;

/** Ask the signed-in assistant for one reply. Each turn starts in a fresh directory. */
export async function askVisitor(
  agent: Visitor,
  brief: Brief,
  conversation: Message[],
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const [command, ...args] = agent === "claude" ? claude : codex;
  const { task, previousActivity, shareableUserMessages } = brief;
  const context = JSON.stringify({
    task,
    previousActivity,
    shareableUserMessages,
    conversation: conversation.map(({ speaker, text }) => ({ speaker, text })),
  });
  const { HOME, USER, PATH, LANG, TMPDIR } = process.env;
  const cwd = await mkdtemp(join(tmpdir(), "verification-visitor-"));
  try {
    const output = await new Promise<string>((resolve, reject) => {
      const child = execFile(
        command,
        args,
        {
          cwd,
          signal,
          timeout: 90_000,
          maxBuffer: 1024 * 1024,
          env: { HOME, USER, PATH, LANG, TMPDIR },
        },
        (error, stdout) => {
          if (error) {
            reject(
              signal.reason ??
                new ProviderProblem(
                  `Check that ${command} is installed and signed in.`,
                ),
            );
            return;
          }
          resolve(stdout.trim());
        },
      );
      child.stdin?.on("error", reject);
      child.stdin?.end(command === "claude" ? context : `${role}\n${context}`);
    });
    if (!output || output.length >= limit) {
      throw new ProviderProblem(
        `The visiting assistant must reply in fewer than ${limit} characters.`,
      );
    }
    return output;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

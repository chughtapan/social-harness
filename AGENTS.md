# Social Harness — agent instructions

This file holds only what is specific to this repository and that no check,
skill or upstream guide already states. Own as little here as possible:

- A rule a tool can enforce becomes a lint, type or architecture check, and
  its sentence is deleted.
- A rule for one kind of work lives in the skill for that work.
- A rule that is not specific to Social Harness belongs upstream: in the
  Google guides, safer-by-default, safer-architecture-lsp, Nx or the agent
  host. Propose it there and link to it; never copy upstream text into this
  repository. The same holds for code: when a dependency, check or guide
  falls short, fix it upstream instead of patching or wrapping it here.

## Skills

Load the skill for the work before starting it. Repository skills live in
`.agents/skills/`; the rest are installed with the agent host. When a named
skill or the language server is not installed, say so and continue with the
repository's own rules.

| Work | Skill |
| --- | --- |
| Plan, design, write, review or land any change | `checklist` |
| Boundaries, APIs, data ownership, code organization | `software-architecture` |
| Public docs and diagrams | `docs` |
| Hosted onboarding | [`skills/setup`](skills/setup/SKILL.md) |
| Review a change | the host's `code-review` skill and the Google code-review author or reviewer guide |
| Simplify or clean up a change | the host's `simplify` skill |
| `.ts`, JavaScript a tool requires, `.sh` | `google-typescript-style`, `google-javascript-style`, `google-shell-style` |
| Tests | `google-swe-testing` |
| Commits and pull requests | `google-swe-change-management` |
| Builds, dependencies, CI | `google-swe-builds-dependencies-and-ci` |
| The lint and architecture gates themselves | `google-swe-engineering-standards` |

New code meets its guide in the commit that introduces it; existing code is
brought along by the change that touches it. Where they disagree, the
repository skills, Effect conventions and the configured tools (Nx, ESLint,
oxfmt) take precedence over an upstream guide.

## Project

Start with [Architecture](docs/architecture.md). Use the names in
[Concepts](docs/concepts), [Protocol adapters](docs/adapters) and
[Reference](docs/reference) for types, fields, functions and tool arguments.
Reconcile a boundary change with its public specification.

- npm packages use the `@social-harness` scope, executables `sharness*`,
  environment variables `SHARNESS_*` and protocol namespaces
  `org.social-harness/*`.
- `main` is the only track. [CONTRIBUTING.md](CONTRIBUTING.md) has setup, the
  checks to run, the pull request steps and the one source for each
  dependency version.
- Effect and `@effect/*` are the runtime idiom. Tooling is TypeScript; write
  `.mjs` or `.js` only for a file a tool cannot load as TypeScript.
- The skills in `skills/` ship to users. When code changes a tool, setting or
  variable a skill names, change the skill in the same pull request. Keep
  them independent of any one agent host.
- Review changes to `examples/` as policy changes.
- `safer-architecture.config.json` is hand-maintained.

## Working

- Answer symbol questions (where is X defined, who calls it, what type is
  this) with the language server. Search text only for breadth.
- Cite code by symbol name (`file.ts → handleFrame`); use `file.ts:NNN` only
  in pull requests, reviews and issues.
- State which checks and reviews actually ran.

<!-- nx configuration start-->
<!-- Leave the start & end comments to automatically receive updates. -->

## General Guidelines for working with Nx

- For navigating/exploring the workspace, use the `nx-workspace` skill when available - it has patterns for querying projects, targets, and dependencies
- When running tasks (for example build, lint, test, e2e, etc.), always prefer running the task through `nx` (i.e. `nx run`, `nx run-many`, `nx affected`) instead of using the underlying tooling directly
- Prefix nx commands with the workspace's package manager (e.g., `pnpm nx build`, `npm exec nx test`) - avoids using globally installed CLI
- You have access to the Nx MCP server and its tools, use them to help the user
- For Nx plugin best practices, check `node_modules/@nx/<plugin>/PLUGIN.md`. Not all plugins have this file - proceed without it if unavailable.
- Check nx_docs or `--help` for a CLI flag you are unsure of

## Scaffolding & Generators

- For scaffolding tasks (creating apps, libs, project structure, setup), use the `nx-generate` skill when available; otherwise inspect the generator help before running it

## When to use nx_docs

- USE for: advanced config options, unfamiliar flags, migration guides, plugin configuration, edge cases
- DON'T USE for: basic generator syntax (`nx g @nx/react:app`), standard commands, things you already know
- The `nx-generate` skill handles generator discovery internally - don't call nx_docs just to look up generator syntax


<!-- nx configuration end-->

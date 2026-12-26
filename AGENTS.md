# Social Harness — agent instructions

This file holds only what is specific to this repository and that no check,
skill or upstream guide already states. Own as little here as possible:

- A rule a tool can enforce becomes a lint, type or architecture check, and
  its sentence is deleted.
- A rule for one kind of work lives in the skill for that work.
- A rule that is not specific to Social Harness belongs upstream: in
  safer-by-default, safer-architecture-lsp, Nx or the agent host. Propose it
  there and link to it; never copy upstream text into this repository. The
  same holds for code: when a dependency, check or guide falls short, fix it
  upstream instead of patching or wrapping it here.

## Skills

Load the skill for the work before starting it. Repository skills live in
`.agents/skills/`; the rest ship with a dependency or the agent host. When a
named skill or the language server is not installed, say so and continue with
the repository's own rules.

| Work | Skill |
| --- | --- |
| Plan, design, write, review or land any change | `checklist` |
| Boundaries, APIs, data ownership, code organization | `software-architecture`, linked from `@chughtapan/safer-architecture-lsp` |
| Write, simplify or review code | `code-style` |
| Public docs and diagrams | `docs` |
| Install or check a deployment | [`skills/setup`](skills/setup/SKILL.md) |
| Review a change | the host's `code-review` skill |
| Simplify or clean up a change | the host's `simplify` skill |
| Nx workspace, tasks and generators | `nx-workspace`, `nx-generate` |

## Project

Social Harness is a middlebox between agents: a firewall checks each message
against the server's norms, and monitoring raises alerts across
conversations. Start with [Architecture](docs/architecture.md). Use the names in
[Concepts](docs/concepts), [Protocol adapters](docs/adapters) and
[Reference](docs/reference) for types, fields, functions and tool arguments.
Reconcile a boundary change with its public specification. When code and the
public docs disagree, the docs win: change the code, or get a decision before
changing the docs.

- npm packages use the `@social-harness` scope, executables `sharness*`,
  environment variables `SHARNESS_*` and protocol namespaces
  `org.social-harness/*`.
- `main` is the only track. [CONTRIBUTING.md](CONTRIBUTING.md) has setup, the
  checks to run, the pull request steps and the one source for each
  dependency version.
- Run build, test, lint and typecheck through `pnpm nx` or the package
  scripts that wrap it.
- Effect and `@effect/*` are the runtime idiom. Tooling is TypeScript; write
  `.mjs` or `.js` only for a file a tool cannot load as TypeScript.
- The skills in `skills/` ship to users. When code changes a tool, setting or
  variable a skill names, change the skill in the same pull request. Keep
  them independent of any one agent host.
- Review changes to `examples/` as policy changes.
- `safer-architecture.config.json` is hand-maintained.
- [VOCABULARY.md](VOCABULARY.md) has one word for each idea in the code. Use
  its words. After adding a name, read it beside the names already there,
  working outwards: its file, then its module, then the vocabulary for the
  whole codebase. When a reader who has seen only the names could not say how
  two of them differ, raise the pair for review, and record the word that is
  chosen in the vocabulary.
- An error message says what is wrong, with the names and values a reader
  needs to find it. It names a remedy (what to set, add, rename, run or
  retry) only when the owner has approved that remedy for that error.

## Working

- Answer symbol questions (where is X defined, who calls it, what type is
  this) with the language server. Search text only for breadth.
- Cite code by symbol name (`file.ts → handleFrame`); use `file.ts:NNN` only
  in pull requests, reviews and issues.
- State which checks and reviews actually ran.

# Social Harness — agent instructions

Repository skills live in `.agents/skills/`: `checklist` holds the project's
design rules, `software-architecture` its engineering practices, and `docs`
its writing guide.

State only what a check cannot.

## Project

Start with [Architecture](docs/architecture.md). Use the names in
[Concepts](docs/concepts), [Protocol adapters](docs/adapters) and
[Reference](docs/reference) for types, fields, functions and tool arguments.

npm packages use the `@social-harness` scope.
Executables use `sharness*`, environment variables use `SHARNESS_*`, and
protocol namespaces use `org.social-harness/*`.

The daemon image is built from the root `Dockerfile`. `main` is the only
track. A pull request title says what changed for a user.

Hosted onboarding is agent-led and lives in the [setup skill](skills/setup/SKILL.md).
When code changes a tool, setting or variable a skill names, change the skill
in the same pull request. Keep the skills independent of any one agent host.
Review changes to `examples/` as policy changes.

An MCP tool description explains its result, failures the caller can correct,
and the alternative tool when callers could confuse the two.

## Toolchain and skills

Use Node from `.node-version` and the pnpm version in `package.json`. Run build,
test, lint, and typecheck through `pnpm nx` or the package scripts that wrap it.
Effect and `@effect/*` are the runtime idiom. Tooling is TypeScript;
`tsconfig.check.json` enforces erasable syntax for the scripts Node runs
directly. Write `.mjs` or `.js` only for a file a tool cannot load as
TypeScript.

Load the Google guide that matches the work: `google-typescript-style` for
`.ts`, `google-javascript-style` for JavaScript a tool requires,
`google-shell-style` for `.sh`, `google-swe-testing`, `google-documentation-guide`,
`google-swe-change-management`, `google-swe-builds-dependencies-and-ci` for
build, dependency, and CI policy, `google-swe-engineering-standards` for the
lint and architecture gates themselves, and the applicable Google code-review
author or reviewer guide. New code meets its guide in the commit that
introduces it; existing code is brought along by the change that touches it.
Repository law, Effect conventions, Nx, ESLint and oxfmt take precedence. Link
to the guide rather than copying it into the repository, and keep tests and
documentation in the change they explain.

State which checks and reviews actually ran.

## Dependency versions

Each dependency version or digest is set in one source for its kind. A copy
exists only where a tool needs a literal value, such as a lockfile, a
Dockerfile `FROM`, or the manifest of something built outside the workspace.

| Kind | Source |
| --- | --- |
| npm dependency range | `catalog` in `pnpm-workspace.yaml` |
| Forced npm resolution | `overrides` in `pnpm-workspace.yaml` |
| Supported Node.js range | `engines.node` in the root `package.json` |
| Node.js for development and CI | `.node-version` |
| pnpm | `packageManager` in the root `package.json` |
| GitHub Action | its one `uses:` ref; pnpm and Node setup live in `.github/actions/setup-toolchain` |

## Code

- Symbol questions (where is X defined, who calls it, what type is
  this) → LSP. Grep/Explore only for breadth or text search.
- Cite by symbol name (`file.ts → handleFrame`), never by line;
  `file.ts:NNN` only in PRs, reviews, and issues.
- Put rationale in JSDoc on the symbol it explains, in the commit message
  or in the docs. Explain invariants and caller obligations that names and
  signatures leave out. Keep change history in git.
- A field that another system defines keeps that system’s name.
- A user-facing error with a known fix says what to do. Error messages and
  CLI `--help` text carry no documentation links.

The root `safer-architecture.config.json` is hand-maintained. `pnpm arch:check`
runs safer-architecture-lsp against it.

## Verify

`pnpm lint` needs a prior `pnpm build` — typed linting resolves against built
`.d.ts` outputs, and CI builds first.

## Docs

Reconcile a boundary change with its public specification. Use the
[docs skill](.agents/skills/docs/SKILL.md) when writing or regenerating
public docs.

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

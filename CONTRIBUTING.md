# Contributing to Social Harness

Set up a Social Harness checkout, verify your change, and submit it for review.

## Prerequisites

- A local checkout of [the repository](https://github.com/chughtapan/social-harness).
- The Node.js version in `.node-version` and the pnpm version in
  `package.json`. With Corepack, `corepack enable` selects the package manager.
- [uv](https://docs.astral.sh/uv/) for the Python examples.
- A PostgreSQL server for the tests, with `SHARNESS_PG_TEST_URL` set to a
  login on it that can create schemas. Each test creates a schema
  of its own and drops it afterward. For example:

  ```bash
  docker run --detach --publish 127.0.0.1:5432:5432 --env POSTGRES_HOST_AUTH_METHOD=trust postgres:17
  export SHARNESS_PG_TEST_URL=postgres://postgres@127.0.0.1:5432/postgres
  ```

## Local setup

Run these commands from the repository root:

```bash
pnpm install --frozen-lockfile
uv sync --locked
```

```bash
pnpm build
```

## Make the change

Branch from `main` and keep one coherent change in the pull request, including
its tests and documentation. Follow the repository's
[conventions](AGENTS.md).

The [specification](docs/architecture.md) and the [norm language](docs/concepts/norms.md)
define the public contracts. Reconcile
an interface change with its specification before implementation.

## Dependency versions

Each dependency version or digest is set in one source for its kind. A copy
exists only where a tool needs a literal value, such as a lockfile, a
Dockerfile `FROM`, or the manifest of something built outside the workspace.

| Kind | Source |
| --- | --- |
| Python for development and CI | `.python-version` |
| Python dependencies | `pyproject.toml` |
| npm dependency range | `catalog` in `pnpm-workspace.yaml` |
| Forced npm resolution | `overrides` in `pnpm-workspace.yaml` |
| Supported Node.js range | `engines.node` in the root `package.json` |
| Node.js for development and CI | `.node-version` |
| pnpm | `packageManager` in the root `package.json` |
| GitHub Action | its one `uses:` ref; pnpm and Node setup live in `.github/actions/setup-toolchain` |

## Before submitting a PR

Build as above, run the affected tests, and check lint and formatting:

```bash
pnpm test:affected
pnpm test:python
```

```bash
pnpm check
```

Build before lint so typed linting can resolve package declarations. Choose
additional tests based on the callers your change affects.

For a documentation change, also check site links:

```bash
pnpm docs:check
```

The result should report no broken internal links.

## Integration tests

Put tests that start a `sharness` process in `tests/integration`. Keep other
tests beside the code they exercise.

Run commands from the repository root. Nx builds the packages each target
needs. The suites use disposable directories and free loopback ports, so local
execution needs permission to bind sockets.

```bash
pnpm nx run @social-harness/integration-tests:test:integration
```

## Documentation

Review a document's prose with the
[writing guide](.agents/skills/docs/SKILL.md). `pnpm docs:dev` previews the
Mintlify site locally.

## Open the pull request

Open against `main`, with a title that says what changed for a user. Explain
the problem, the resulting behavior, and which checks ran. Link the issue when
one exists.

For a vulnerability, use the
[security reporting procedure](SECURITY.md).

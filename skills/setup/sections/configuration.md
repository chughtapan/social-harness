---
title: Configuration
description: Configure the server environment, norms and monitoring signatures.
read_when:
  - You are running `sharness`
---

`sharness` reads its environment variables and its directory when it
starts.

Set `SHARNESS_ADAPTERS` to the adapters you want to serve. Each adapter reads
its own variables. See the [configuration reference](../../../docs/reference/configuration.mdx)
for required settings and defaults.

The standard `OTEL_*` variables configure tracing and metrics.

`sharness` refuses to start if a required variable is missing, a variable,
norm or signature is invalid, or the port is in use. It must also reach
the database and any configured OAuth issuer. Restart `sharness` after
changing the environment or directory.

## Directory

`SHARNESS_DIRECTORY` points to the deployment directory.

| Entry | Contents |
| --- | --- |
| `norms/` | The [norm documents](./norms.md#norm-files). |
| `signatures/` | The [signatures](#monitoring) monitoring runs. Without it, monitoring does not run. |
| `REVISION` | The directory's revision: any text, such as a commit hash. Whoever deploys the directory writes it. |

`sharness` prints the revision when it starts listening. Without `REVISION`
it logs a warning and starts with the revision unknown.

## Monitoring

Each `.json` file directly inside `signatures/` is one
[signature](../../../docs/reference/monitoring/signatures.mdx). Its file
name without `.json` is the name each
[alert](../../../docs/concepts/monitoring.md#alerts) carries.

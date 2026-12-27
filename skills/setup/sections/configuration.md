---
title: Configuration
description: Configure the server environment, norms, firewall rules and monitoring signatures.
read_when:
  - You are running `sharness`
---

`sharness` reads its environment variables and its directory when it
starts.

Use the [configuration reference](../../../docs/reference/configuration.mdx)
for `sharness` settings. For an existing PAP Server, set `PROXY_MODE` on the
[proxy](proxy.md#run-the-reference). Set `SHARNESS_URL` and
`SHARNESS_PAP_API_KEY` on the proxy and, in full enforcement, on the
[hook](hook.md#add-the-reference). Use the same API key as `sharness`.

The standard `OTEL_*` variables configure tracing and metrics.

`sharness` refuses to start if a required variable is missing, a variable
or a file in its directory is invalid, or the port is in use. It must also reach
the database and any configured OAuth issuer. Restart `sharness` after
changing the environment or directory.

## Directory

`SHARNESS_DIRECTORY` points to the deployment directory.

| Entry | Contents |
| --- | --- |
| `norms/` | The [norm documents](./norms.md#norm-files). |
| `rules/` | The [firewall rules](#firewall) the deployment adds. |
| `signatures/` | The [signatures](#monitoring) monitoring runs. Without signatures, monitoring observes no events. |
| `REVISION` | The directory's revision: any text, such as a commit hash. Whoever deploys the directory writes it. |

`sharness` prints the revision when it starts listening. Without `REVISION`
it logs a warning and starts with the revision unknown.

## Firewall

Each `.json` file directly inside `rules/` is one
[firewall rule](../../../docs/reference/firewall.mdx#rule-types). Name the
file `<priority>-<name>.json`, such as `10-burst.json`. The firewall runs the
rules from the lowest priority to the highest, then checks the message
against its norm. When a rule blocks a message, the server stores which rule
blocked it. For `10-burst.json` it stores `10-burst`.

The file names a rule type in `type`. Its other fields configure the rule:

```json
{ "type": "client-message-limit", "limit": 20, "windowMinutes": 1 }
```

A rule that reads alerts names one of the [signatures](#monitoring) in
`signature`.

## Monitoring

Each `.json` file directly inside `signatures/` is one
[signature](../../../docs/reference/monitoring/signatures.mdx). Each
[alert](../../../docs/concepts/monitoring.md#alerts) says which signature
raised it. For `client-requests.json` it says `client-requests`.

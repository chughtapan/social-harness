---
title: Configuration
description: The environment variables and directory of `sharness`, the Social Harness server process.
read_when:
  - You are running `sharness`
---

`sharness` reads its environment variables and its directory when it
starts.

The [configuration reference](../../../docs/reference/configuration.mdx) lists every
variable:

- [`ServerVariables`](../../../docs/reference/configuration.mdx#servervariables),
  which `sharness` always reads. `SHARNESS_ADAPTERS` names the adapters to serve,
  and each adapter reads its own variables.
- `mcp` serves [MCP](../../../docs/adapters/mcp.md):
  [`McpVariables`](../../../docs/reference/configuration.mdx#mcpvariables). A
  hosted server uses OAuth, with
  [`McpOAuthVariables`](../../../docs/reference/configuration.mdx#mcpoauthvariables).
  A local experiment sets
  [`SHARNESS_MCP_LOCAL_TOKENS`](../../../docs/reference/configuration.mdx#mcplocalvariables).
- `pap` serves
  [`POST /pap/messages`](../../../docs/adapters/pap.md#post-papmessages) to an
  existing PAP server:
  [`PapVariables`](../../../docs/reference/configuration.mdx#papvariables).
- `pap-client-agents` serves the PAP endpoints to Client Agents itself, and needs
  `mcp`:
  [`PapClientAgentsVariables`](../../../docs/reference/configuration.mdx#papclientagentsvariables).
- [`DecisionProviderVariables`](../../../docs/reference/configuration.mdx#decisionprovidervariables),
  for the provider that judges described fields.

The standard `OTEL_*` variables configure tracing.

`sharness` refuses to start when a variable is missing or invalid, when the
norms, rules or signatures are invalid, when a configured OAuth issuer or the
database cannot be reached, or when the port is in use. It says which variable to fix. Restart
it to apply a change to a variable or the directory.

## Directory

`SHARNESS_DIRECTORY` names the directory that holds what the server enforces:

| Entry | Contents |
| --- | --- |
| `norms/` | The [norm documents](./norms.md#publishing-norms). |
| `rules/` | The [firewall rules](#firewall-rules) the deployment adds. |
| `signatures/` | The [signatures](#monitoring) monitoring runs. Without it, monitoring does not run. |
| `REVISION` | The directory's revision: any text, such as a commit hash. Whoever publishes the directory writes it. |

`sharness` prints the revision when it starts listening. Without `REVISION`
it logs a warning and starts with the revision unknown.

## Firewall rules

Each `.json` file directly inside `rules/` is one
[firewall rule](../../../docs/reference/firewall/rules.mdx). Name it
`<priority>-<name>.json`: the firewall runs the rules in the order of their
priorities, before it checks the message against its norm. The file name
without `.json` is the name a blocked event carries.

## Monitoring

Each `.json` file directly inside `signatures/` is one
[signature](../../../docs/reference/monitoring/signatures.mdx). Its file
name without `.json` is the name each
[alert](../../../docs/concepts/monitoring.md#alerts) carries.

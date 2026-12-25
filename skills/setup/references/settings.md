---
title: Settings
description: The environment variables and directory of the Social Harness daemon.
read_when:
  - You are running a daemon
---

The daemon, `sharnessd`, reads its environment variables and its directory
when it starts.

The [settings reference](../../../docs/reference/settings.mdx) lists every
variable:

- [`ServerVariables`](../../../docs/reference/settings.mdx#servervariables),
  which every daemon reads. `SHARNESS_ADAPTERS` names the adapters to serve,
  and each adapter reads its own variables.
- `mcp` serves [MCP](../../../docs/adapters/mcp.md):
  [`McpVariables`](../../../docs/reference/settings.mdx#mcpvariables). A
  hosted server uses OAuth, with
  [`McpOAuthVariables`](../../../docs/reference/settings.mdx#mcpoauthvariables).
  A local experiment sets
  [`SHARNESS_MCP_LOCAL_TOKENS`](../../../docs/reference/settings.mdx#mcplocalvariables).
- `pap` serves
  [`POST /pap/messages`](../../../docs/adapters/pap.md#post-papmessages) to an
  existing PAP server:
  [`PapVariables`](../../../docs/reference/settings.mdx#papvariables).
- `pap-direct` serves the PAP endpoints to Client Agents itself, and needs
  `mcp`:
  [`PapDirectVariables`](../../../docs/reference/settings.mdx#papdirectvariables).
- [`DecisionProviderVariables`](../../../docs/reference/settings.mdx#decisionprovidervariables),
  for the provider that judges described fields.

The standard `OTEL_*` variables configure tracing.

The daemon refuses to start when a variable is missing or invalid, when the
norms or signatures are invalid, when a configured OAuth issuer or the
database cannot be reached, or when the port is in use. It says which variable to fix. Restart
the daemon to apply a change to a variable or the directory.

## Directory

`SHARNESS_DIRECTORY` names the directory that holds what the server enforces:

| Entry | Contents |
| --- | --- |
| `norms/` | The [norm documents](./norms.md#publishing-norms). Without it, the server has the [built-in `message` norm](../../../docs/concepts/norms.md#built-in-message-norm). |
| `signatures/` | The [signatures](#monitoring) monitoring runs. Without it, monitoring does not run. |
| `REVISION` | The directory's revision: any text, such as a commit hash. Whoever publishes the directory writes it. |

The daemon prints the revision when it starts listening. Without `REVISION`
it logs a warning and starts with the revision unknown.

## Monitoring

Each `.json` file directly inside `signatures/` is one signature. Its file
name without `.json` is the name each
[alert](../../../docs/concepts/monitoring.md#alerts) carries:

| Property | Requirement |
| --- | --- |
| `type` | Required. `threshold`. |
| `feature` | Required. `client-conversation-load` counts the conversations each Client Agent started in the last 7 days. `client-message-type-load` counts the allowed messages of one type in each Client Agent's conversations in the last 7 days, whichever side sent them. `client-unfinished-instances` counts the instances in each Client Agent's conversations that a message of one type started in the last 7 days and no message has ended. |
| `messageType` | The `norm` and `type` to count. Required with `client-message-type-load` and `client-unfinished-instances`. |
| `threshold` | Required. A whole number of one or more. The signature raises an alert when the count reaches it, and again only after the count has been below it. |

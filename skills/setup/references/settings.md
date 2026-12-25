---
title: Settings
description: The environment variables and directory of the Social Harness daemon.
read_when:
  - You are running a daemon
---

On start, the daemon, `sharnessd`, reads its environment variables and creates
its tables if the database lacks them. The database stores messages and
firewall decisions as written, so protect it as you would the messages
themselves.

The [settings reference](../../../docs/reference/settings.mdx) lists every
variable:

- [`ServerVariables`](../../../docs/reference/settings.mdx#servervariables),
  which every daemon reads. `SHARNESS_ADAPTERS` names the adapters to serve,
  and each adapter reads its own variables.
- `mcp` serves [MCP](../../../docs/adapters/mcp.md):
  [`McpVariables`](../../../docs/reference/settings.mdx#mcpvariables).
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
norms or signatures are invalid or the norms need a decision provider that is
not configured, when a configured OAuth issuer or the database cannot be
reached, or when the port is in use. It says which variable to fix. Restart
the daemon to apply a change to a variable or the directory.

## Directory

`SHARNESS_DIRECTORY` names the directory that holds what the server enforces:

| Entry | Contents |
| --- | --- |
| `norms/` | The [norm documents](./norms.md#publishing-norms). |
| `signatures/` | The [signatures](#monitoring) monitoring runs. Without it, monitoring does not run. |
| `REVISION` | The directory's revision: any text, such as a commit hash. Whoever publishes the directory writes it. |

The daemon prints the revision when it starts listening. Without `REVISION`
it logs a warning and starts with the revision unknown.

## MCP authentication

Hosted servers use OAuth:
[`McpOAuthVariables`](../../../docs/reference/settings.mdx#mcpoauthvariables).
Its Host header must name the resource's hostname, and so must its Origin
header if it sends one. A token is checked on every request, so a host must
renew an expiring token before its next request.

For a local experiment, set
[`SHARNESS_MCP_LOCAL_TOKENS`](../../../docs/reference/settings.mdx#mcplocalvariables).
The endpoint is HTTP on the configured port at `/mcp`. Restart with fresh
values to rotate the tokens.

## PAP endpoints

The `pap-direct` adapter serves Client Agents over the
[Personal Agent Protocol](https://personalagentprotocol.org/docs/1.0/spec),
while the Server Agent uses MCP.

## Decision provider

A check retries twice after a failure that may be temporary, such as a rate
limit.

## Monitoring

Each `.json` file directly inside `signatures/` is one signature. Its file
name without `.json` is the name each
[alert](../../../docs/concepts/monitoring.md#alerts) carries:

| Property | Requirement |
| --- | --- |
| `type` | Required. What the signature counts. `client-conversation-load`: the conversations each Client Agent started. `client-message-type-load`: the allowed messages of one type in each Client Agent's conversations, whichever side sent them. `client-unfinished-instances`: the instances of one norm that started in each Client Agent's conversations, less those that ended. `message-type-clients`: the Client Agents whose conversations had an allowed message of one type, whichever side sent it. `message-type-load`: the allowed messages of one type, whichever side sent them. |
| `windowHours` | Required. How many hours before each message the signature counts. |
| `messageType` | The `norm` and `type` to count. Required with `client-message-type-load`, `message-type-clients` and `message-type-load`. |
| `norm` | Required with `client-unfinished-instances`. The name of the norm. |
| `threshold` | Required. A whole number of one or more, or a [threshold that moves](#thresholds-that-move). The signature raises an alert when the count reaches it, and again only after the count has been below it. |

### Thresholds that move

With the types that start with `client-`, the threshold can depend on the
Client Agent's reputation: a score that rises from 0 to at most 2.99 as the
Client Agent abandons instances, and falls as its instances end. An instance is
abandoned when the Server Agent sent its last message and the Client Agent then
stays silent for 30 minutes or starts another conversation.

| Property | Requirement |
| --- | --- |
| `usualAbandonment` | Required. The share of instances legitimate Client Agents abandon, above 0 and below 0.8. |
| `levels` | Required. A list of `from` and `threshold`. Each `threshold` applies when the score is at least `from`, up to the next. The first `from` is 0 and each is higher than the one before. |

With `message-type-clients` and `message-type-load`, `levels` alone makes the
threshold depend on the usual number of conversations clients start in an hour,
an average in which an hour counts half as much a day later.

Those two types can instead use a running sum, which rises with the count and
drains at twice its usual rate:

| Property | Requirement |
| --- | --- |
| `runningSum` | Required. A whole number of one or more. The signature raises an alert when the running sum reaches it, and again only after the sum or the count has been below its threshold. |
| `baseThreshold` | Required. A whole number of one or more. The signature raises no alert while the count is below it. |

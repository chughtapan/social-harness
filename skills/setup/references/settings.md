---
title: Settings
description: The environment variables and settings file of the Social Harness daemon.
read_when:
  - You are running a daemon
---

On start, the daemon, `sharnessd`, reads its settings file and creates its
tables if the database lacks them. The database stores messages and firewall
decisions as written, so protect it as you would the messages themselves.

| Environment variable | Value |
| --- | --- |
| `SHARNESS_DATABASE_URL` | A PostgreSQL connection URL (`postgres://user:password@host:5432/database`) |
| `SHARNESS_CONFIG_FILE` | Path to the settings file |
| `SHARNESS_API_KEY` | The key a PAP server presents. Required with `adapters`. |
| `SHARNESS_DECISION_PROVIDER_KEY` | The decision provider's API key. Required when the settings name a provider. |

The standard `OTEL_*` variables configure tracing.

The daemon refuses to start when the settings file is missing or invalid,
when the norms or signatures are invalid or the norms need a decision provider
that is not configured, when a configured OAuth issuer or the database cannot
be reached, or when the port is in use.

## Settings file

The settings file is a JSON document. Unknown properties are refused. Restart
the daemon to apply a change to it, the directory or a key. The
[settings reference](../../../docs/reference/settings.mdx) lists its
properties:

- [`ServerSettings`](../../../docs/reference/settings.mdx#serversettings),
  which every settings file has.
- [`PapServerSettings`](../../../docs/reference/settings.mdx#papserversettings),
  for a daemon that serves
  [`POST /pap/messages`](../../../docs/adapters/pap.md#post-papmessages) to an
  existing PAP server.
- [`McpSettings`](../../../docs/reference/settings.mdx#mcpsettings), for a
  daemon that serves [MCP](../../../docs/adapters/mcp.md) instead.

## Directory

`directory` names the directory that holds what the server enforces:

| Entry | Contents |
| --- | --- |
| `norms/` | The [norm documents](./norms.md#publishing-norms). Without it, the server has the [built-in `message` norm](../../../docs/concepts/norms.md#built-in-message-norm). |
| `signatures/` | The [signatures](#monitoring) monitoring runs. Without it, monitoring does not run. |
| `REVISION` | The directory's revision: any text, such as a commit hash. Whoever publishes the directory writes it. |

The daemon prints the revision when it starts listening. Without `REVISION`
it logs a warning and starts with the revision unknown.

## MCP authentication

Hosted servers use OAuth: an
[`OAuthSetting`](../../../docs/reference/settings.mdx#oauthsetting). Its Host
header must name the resource's hostname, and so must its Origin header if it
sends one. A token is checked on every request, so a host must renew an
expiring token before its next request.

For a local experiment, use a
[`LocalSetting`](../../../docs/reference/settings.mdx#localsetting). The
endpoint is HTTP on the configured port at `/mcp`. Restart with fresh values
to rotate the tokens.

## PAP endpoint

`poppy` serves Client Agents over the
[Personal Agent Protocol](https://personalagentprotocol.org/docs/1.0/spec),
while the Server Agent uses MCP. It is an
[`EndpointsSetting`](../../../docs/reference/settings.mdx#endpointssetting).

## Decision provider

`decisionProvider` is a
[`DecisionProviderSetting`](../../../docs/reference/settings.mdx#decisionprovidersetting).
A check retries twice after a failure that may be temporary, such as a rate
limit.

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

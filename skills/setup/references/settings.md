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
when the norms do not compile or need a decision provider that is not
configured, when a configured OAuth issuer or the database cannot be reached,
or when the port is in use.

## Settings file

The settings file is a JSON document. Unknown properties are refused. Restart
the daemon to apply a change to it, the norm documents or a key.

| Property | Requirement |
| --- | --- |
| `port` | Required. An integer from 1 to 65535. |
| `host` | Required. The address to listen on. |
| `normsDirectory` | Optional. The [norms directory](./norms.md#publishing-norms), relative to the settings file. Without it, the server has the [built-in `message` norm](../../../docs/concepts/norms.md#built-in-message-norm). |
| `decisionProvider` | Optional. The [decision provider](#decision-provider). Required when a norm gives a string, list or record field a description. |
| `monitoring` | Optional. The [signatures](#monitoring) monitoring runs. |

A daemon for an existing PAP server also takes `"adapters": { "pap": {} }`,
and serves [`POST /pap/messages`](../../../docs/adapters/pap.md#post-papmessages).
A daemon that serves [MCP](../../../docs/adapters/mcp.md) takes these instead:

| Property | Requirement |
| --- | --- |
| `authentication` | Required. See [MCP authentication](#mcp-authentication). |
| `serverAgent.subject` | Required. The `subject` of the Server Agent's access token. Every other subject is a Client Agent's user. |
| `poppy` | Optional. The [PAP endpoint](#pap-endpoint). |

## MCP authentication

Hosted servers use OAuth. The settings take these properties:

| Property | Meaning |
| --- | --- |
| `resource` | The URL of the daemon's `/mcp` endpoint. |
| `issuer` | The OAuth issuer's URL. |
| `scope` | The scope an access token must carry. |

A request must present an access token the issuer signed with RS256 for the
resource, with the claims `sub`, `client_id` and `agent_id`. Its Host header
must name the resource's hostname, and so must its Origin header if it sends
one. A token is checked on every request, so a host must renew an expiring
token before its next request.

For a local experiment, select `"mode": "local"` and supply
`tokenEnvBySubject`, an object mapping each subject to the name of an
environment variable holding its bearer token. Include the Server Agent's
subject. Each token must be nonempty and distinct. Local mode accepts the
literal loopback addresses `127.0.0.1` and `::1`. The endpoint is HTTP on the
configured port at `/mcp`. The tokens expire one hour after startup. Restart
with fresh values to rotate them.

## PAP endpoint

`poppy` serves Client Agents over the
[Personal Agent Protocol](https://personalagentprotocol.org/docs/1.0/spec),
while the Server Agent uses MCP.

| Property | Requirement |
| --- | --- |
| `url` | Required. The public URL the endpoint is served under. Conversations are at `{url}/conversations`. |
| `identifier` | Required. The company's identifier, which Session JWTs name as their audience: its OAuth issuer, or `https://` and its domain. |
| `allowLoopbackAgents` | Optional, default false. Accepts personal agents whose metadata is on a loopback address, over HTTP too, for tests and local runs. |

## Decision provider

| Property | Requirement |
| --- | --- |
| `model` | Required. The model to use at Jev, the one provider supported. |
| `minimumProbability` | From 0.5 to 1, default 0.8. The firewall blocks a message when the provider's answer is below it. |
| `timeoutMilliseconds` | Default 15000. The time all of one check's requests may take together. |
| `maximumConcurrentChecks` | From 1 to 32, default 4. How many checks may ask the provider at once. |

A check retries twice after a failure that may be temporary, such as a rate
limit.

## Monitoring

`signatures` maps the name each [alert](../../../docs/concepts/monitoring.md#alerts)
carries to a signature:

| Property | Requirement |
| --- | --- |
| `type` | Required. `threshold`. |
| `feature` | Required. `client-conversation-load` counts the conversations each Client Agent started in the last 7 days. `client-message-type-load` counts the allowed messages of one type in each Client Agent's conversations in the last 7 days, whichever side sent them. `client-unfinished-instances` counts the instances in each Client Agent's conversations that a message of one type started in the last 7 days and no message has ended. |
| `messageType` | The `norm` and `type` to count. Required with `client-message-type-load` and `client-unfinished-instances`. |
| `threshold` | Required. A whole number of one or more. The signature raises an alert when the count reaches it, and again only after the count has been below it. |

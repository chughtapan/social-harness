---
title: Configuration
description: Configure the server environment, norms, firewall rules and monitoring signatures.
read_when:
  - You are running `sharness`
---

Set the [server variables](../../../docs/reference/configuration.mdx)
and the variables for each adapter in `SHARNESS_ADAPTERS`.
For an existing PAP Server, select `pap`. Use the same `SHARNESS_PAP_API_KEY`
on `sharness`, the [proxy](proxy.md#run-the-reference) and, in full
enforcement, the [hook](hook.md#add-the-reference).

The standard `OTEL_*` variables configure tracing and metrics.

`sharness` refuses to start if a required variable is missing, a variable
or a file in its directory is invalid, or the port is in use. It must also reach
the database and any configured OAuth issuer. Restart `sharness` after
environment changes. Directory changes require a restart on unmanaged
deployments. For [managed revisions](run-sharness.md#managed-revisions),
[publish the directory](#publish) and verify the serving revision.

## Directory

`SHARNESS_DIRECTORY` points to the deployment directory.

| Entry | Contents |
| --- | --- |
| `norms/` | The [norm files](./norms.md#norm-files). |
| `rules/` | The [firewall rules](#firewall) the deployment adds. |
| `signatures/` | The [signatures](#monitoring) monitoring runs. |
| `REVISION` | The directory's revision: any text, such as a commit hash. Whoever deploys the directory writes it. |

`sharness` prints the revision when it starts listening. Without `REVISION`
it logs a warning and starts with the revision unknown.

## Firewall

Each `.json` file directly inside `rules/` is one
[firewall rule](../../../docs/reference/firewall/rules.mdx#rule-types). Name the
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

### Infer types from plain text

A norm describes how agents exchange messages. Inference identifies
which of its message types match a delivered plain-text turn. It neither
extracts structured field values nor changes what the other agent receives.
Explain that the decision provider receives the conversation through the
current message, typed norms and questions about the latest turn. Discuss
[text rules](norms.md#text-rules) separately.

For plain text, confirm permission, load the selected typed norms and set
`SHARNESS_INFER_MESSAGE_TYPES=true` with `SHARNESS_PLAIN_TEXT=true`.
The built-in plain-text norm alone has no application types to classify.
Use the [supported provider](../../../docs/reference/configuration.mdx#decisionprovidervariables)
(Jev in the stock CLI). Confirm model, cost and minimum probability.
Set `SHARNESS_DECISION_PROVIDER_MODEL` and supply
`SHARNESS_DECISION_PROVIDER_KEY` through the deployment secret store.
Never substitute an agent subscription for those credentials.

Inference can start with zero signatures on a runtime supporting that
capability. Verify fresh stored results. If the deployed version requires
signatures first, report the version gap and obtain the supported runtime.
Never add a placeholder signature. For structured-only traffic, preserve
`SHARNESS_PLAIN_TEXT=false` and verify declared types.

### Select signatures

A signature watches for a pattern over time. Agree on the behavior,
scope, time window and alert budget. Reuse approved files or reviewed
[calibration outputs](background.md#coordinate-the-skills). Record the
source of each threshold. Check for firewall rules that consume alerts
before proposing changes. An alert is recorded on a threshold crossing.
A signature alone does not block a message.

### Publish

Run `sharness validate-config <directory>` with the deployment's settings.
Compare accepted norms, rules and signatures with the intended set.
Resolve errors before activation. Preserve the existing directory startup
path for an initial install. For managed deployments, use the separate
authenticated management listener with its bearer secret, never an agent
endpoint. Read `GET /revision` and inspect `GET /revisions`. Send the
validated complete file map (relative paths to contents), expected parent
revision and optional note to `PUT /revision`. On a conflict read the
current revision and reassess. Never retry a stale overwrite.

Check `GET /status` for the published and serving revisions and reload
failure. Verify fresh exchanges against the serving revision. A successful
upload alone proves nothing about activation. If management is unavailable,
report the missing capability and leave autonomous publication blocked.
Never restart the business agent or implement revision storage in setup.

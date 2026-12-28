---
title: PAP adapter
description: How the Personal Agent Protocol represents agents, norms and messages.
read_when:
  - You are connecting a PAP server
  - You need the message format
---

The Client Agent connects to the Server using the [Personal Agent Protocol (PAP)](https://personalagentprotocol.org/docs/1.0/spec) through Social Harness.

## Actors

- **Client Agent** — The personal agent that acts for a User and connects to the Server.
- **Server** — The PAP service that connects Client Agents to the Server Agent. An existing Server can retain its own PAP endpoints.
- **PAP Adapter** — The Social Harness component that verifies PAP Sessions and translates messages. It can also serve PAP endpoints, depending on the integration.

The PAP Adapter MUST verify each request’s **Session** and construct the [`AgentCard`](../architecture.md#agent-identity) using `iss`, `sub` and, when the Session has one, `agent_id`. It MUST reject messages with `author.type` set to `human`.

## Norm discovery

This section applies to an integration that enforces the norms. The integration MUST make the `norms` skill discoverable through PAP. The PAP Adapter or Server that handles the PAP tasks endpoint MUST include the skill in the response’s `skill_index`. The integration MUST advertise that endpoint as `tasks.endpoint` in `poppy.json`, following [PAP task discovery](https://personalagentprotocol.org/docs/1.0/spec#9-task-coverage).

A Server that retains its own PAP endpoints MUST add the skills that [`GET /pap/tasks`](#get-paptasks) lists to the `skill_index` of its own tasks response. It MUST send each `GET` under `/pap/skills/` on its public host to Social Harness.

The Client Agent SHOULD read the skill from its advertised URL before sending its first message.

## Messages

The PAP Adapter MUST reject messages unless they contain exactly one of the top-level fields `text` and `data`. The PAP Adapter MUST use the following mapping.

| PAP message | Social Harness message fields |
| --- | --- |
| `text` | A `say` message under the `message` norm |
| `data` | The contents of `data`, unchanged |

## Reading events

When the PAP Adapter serves [conversation events](https://personalagentprotocol.org/docs/1.0/spec#reading-events), each event’s ID is its [cursor](../architecture.md#conversations). Without a cursor, a read starts at the beginning of the conversation.

## `POST /pap/messages`

The PAP Server sends Social Harness one client message or server reply. Social Harness reports whether it allowed or blocked the message.

### Request

```text
Authorization: Bearer <SHARNESS_PAP_API_KEY>
Content-Type: application/json
```

| JSON field | Value |
| --- | --- |
| `conversationId` | The conversation’s ID. |
| `id` | An ID for the message. |
| `sender` | For a client message, an object with `iss`, `sub` and optionally `agent_id`. For a reply, the string `"server"`. |
| `message` | The PAP message described above. |

### Response

Social Harness returns HTTP `200` for either result with `conversationId` and `type` (`"allowed"` or `"blocked"`). The response for a blocked message also includes `feedback`, an array of strings.

| HTTP status | Meaning |
| --- | --- |
| `400` | Invalid request, or the conversation is closed. |
| `401` | Missing or invalid API key. |
| `404` | Unknown conversation for this sender. |
| `503` | Social Harness could not complete the check. |

## `POST /pap/conversations`

The PAP Server gives a conversation a second ID. Social Harness then takes either ID as `conversationId` in `POST /pap/messages`. A PAP Server uses this when it sends a first message before the conversation has the ID its later messages carry.

The request carries the same headers as `POST /pap/messages`.

| JSON field | Value |
| --- | --- |
| `conversationId` | The ID the conversation has. |
| `alias` | The second ID. |

Social Harness returns HTTP `204` when it assigns the alias or the same conversation already has it. If the alias names another conversation, Social Harness MUST keep the original assignment and return HTTP `409`. The statuses `400`, `401` and `503` mean what they mean for `POST /pap/messages`.

## `GET /pap/tasks`

Social Harness returns a PAP tasks response whose `skill_index` lists the `norms` skill. The request carries the same `Authorization` header as `POST /pap/messages`.

The skill’s `url` is `/pap/skills/norms/SKILL.md`. A Client Agent resolves it against the tasks endpoint that lists the skill, which is on the Server’s public host.

## `GET /pap/skills/norms/SKILL.md`

Social Harness returns the text of the `norms` skill. The request needs no key.

## Terminology

The key words **MUST**, **MUST NOT**, **REQUIRED**, **SHALL**, **SHALL NOT**, **SHOULD**, **SHOULD NOT**, **RECOMMENDED**, **NOT RECOMMENDED**, **MAY**, and **OPTIONAL** in this document are to be interpreted as described in BCP 14 ([RFC 2119](https://www.rfc-editor.org/rfc/rfc2119) and [RFC 8174](https://www.rfc-editor.org/rfc/rfc8174)) when, and only when, they appear in all capitals.

## Related documents

- [Setup](https://github.com/chughtapan/social-harness/blob/main/skills/setup/SKILL.md)
- [Messages](../architecture.md#messages)
- [Conversations](../architecture.md#conversations)
- [Norms](../concepts/norms.md)

---
title: Messages
---

A **message** identifies its sender and carries its content in `fields`. For structured messages, the sender MUST specify the [norm](./norms.md) (`norm`) and **message type** (`type`) in `fields`. The message type’s JSON Schema defines the remaining fields.

Social Harness MAY accept free text from either agent only when the server has configured the [built-in `message` norm](./norms.md#built-in-message-norm). The adapter supplies `norm` and `type` on the sender’s behalf, mapping the text to a `say` message under that norm.

## Related documents

- [`Message`](../reference/messages.md#messages)

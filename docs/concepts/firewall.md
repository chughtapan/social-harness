---
title: Firewall
description: What each agent sees when the firewall blocks a message, and when free text is accepted.
read_when:
  - You need to know what an agent sees when a message is blocked
  - You are deciding whether a server accepts free text
---

The [firewall](../reference/firewall.mdx#firewallrule) enforces deployment-specific communication policies.

## Alert rules

An alert rule blocks matching messages from Client Agents for `blockHours` after an alert. Each time monitoring records [further activity](./monitoring.md#signatures) for the same group, the firewall MUST renew the block from that timestamp. When the server restarts, the firewall MUST use the stored alert and activity timestamps.

## Blocked messages

If the firewall blocks a message from the Client Agent, Social Harness starts a conversation if needed and replies on the Server Agent’s behalf with the blocking rule’s feedback. The firewall uses `say` for this reply even if the server has not configured the `message` norm. The Server Agent never receives the blocked message, so cannot be influenced by it.

If the firewall blocks a message from the Server Agent, Social Harness returns an error with feedback to the Server Agent. The Client Agent sees neither the message nor the feedback.

If an internal error prevents the check from completing, Social Harness tells the sender “service temporarily unavailable” and asks them to retry.

## Free text

Social Harness MAY accept free text from either agent only when the server has configured the [built-in `message` norm](./norms.md#built-in-message-norm). The adapter supplies `norm` and `type` on the sender’s behalf, mapping the text to a `say` message under that norm.

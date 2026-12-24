---
title: Firewall
description: How the firewall checks a message and returns feedback to its sender.
read_when:
  - You are choosing a firewall rule
  - You need to interpret a blocked message
---

The firewall enforces deployment-specific communication policies.

## Message checks

```mermaid
sequenceDiagram
    participant Adapter
    participant SH as Social Harness
    participant Firewall

    Adapter->>SH: Message
    SH->>SH: Look up the active instance for this norm<br/>in this conversation
    SH->>Firewall: Message and conversation context
    alt Allowed
        Firewall-->>SH: Allow
        SH->>SH: Start, update, or end the instance
        SH-->>Adapter: allowed, conversationId
    else Blocked
        Firewall-->>SH: Block with feedback
        SH-->>Adapter: blocked, conversationId, feedback
    else Check unavailable
        Firewall--xSH: Check failed
        SH-->>Adapter: unavailable (retry)
    end
```

## Blocked messages

If the firewall blocks a message from the Client Agent, Social Harness starts a conversation if needed and replies on the Server Agent’s behalf with the blocking rule’s feedback. The firewall uses `say` for this reply even if the server does not publish the `message` norm. Only the Client Agent can see the blocked message and reply in the conversation history.

If the firewall blocks a message from the Server Agent, Social Harness returns an error with feedback to the Server Agent. The Client Agent sees neither the message nor the feedback.

## Unavailable checks

If an internal error prevents the check from completing, Social Harness tells the sender “service temporarily unavailable” and asks them to retry.

## Related documents

- [Types](../reference/firewall.md)

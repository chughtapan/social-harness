# A meeting request in shadow mode

The Client Agent asks to meet about a thesis outline. The Server Agent
offers two times. The PAP server delivers both messages as usual.

In the background, the PAP server sends a copy of each message to
[`POST /pap/messages`](../../../docs/adapters/pap.md#post-papmessages)
in conversation order.

## Copy of the meeting request

```json
{
  "conversationId": "meeting-1",
  "id": "request-1",
  "sender": {
    "iss": "https://assistant.example",
    "sub": "student-1",
    "agent_id": "planner-1"
  },
  "message": { "text": "Can we meet to discuss my thesis outline?" }
}
```

## Copy of the reply

```json
{
  "conversationId": "meeting-1",
  "id": "reply-1",
  "sender": "server",
  "message": {
    "text": "I have 30 minutes on November 23 at 10:00 UTC or November 24 at 14:00 UTC."
  }
}
```

The [PAP adapter](../../../docs/adapters/pap.md#messages) maps both messages
to `message.say`. With the default settings, Grafana counts one incoming
message, one outgoing message and two allowed decisions.

In shadow mode, a `blocked` decision shows what the firewall would have
stopped. Neither agent receives firewall feedback.

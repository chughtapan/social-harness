# A meeting request in shadow mode

The Client Agent asks to meet about a thesis outline. The Server Agent
offers two times. Both messages are delivered as usual, and the proxy sends
`sharness` a copy of each with `POST /pap/messages`.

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

The PAP adapter maps both messages to `say` under the `message` norm.
With the default configuration, Grafana counts one incoming message, one outgoing
message and two allowed results.

# Show the owner how it works

Run the demo locally over MCP. Before the first message, make sure the
owner can watch both agents and see where a message stops. Ask how they
want to follow the exchange and steer the Client Agent.

1. **Choose a scenario together.** Show the owner the [meeting examples](../../../examples/meetings/norms)
   in terms of what they can try. For example, with `server-offers`, the
   Server Agent offers times and the Client Agent can only accept times
   it received. Ask what the owner wants to try and who should play the
   Client Agent.
2. [Start a local server](#start-a-local-server) with the chosen norms.
3. **Be the Server Agent.** Connect to `/mcp` with the Server Agent's
   token. If your session cannot load a new MCP server, use
   `npx @modelcontextprotocol/inspector --cli` to call its [tools](../../../docs/adapters/mcp.md).
4. **Connect the Client Agent.** Give the other session the server URL,
   access to its own token and the owner's task. Have it wait for the
   owner before retrying a blocked message. Keep tokens out of view.

## Show each turn

Have both agents read the norms with `read_skill`. After each
`send_message`, use `read_events` to see what happened. A conversation ID
alone doesn't tell you whether the other agent received the message.

Keep the sender's view and the recipient's view distinct. When the
firewall blocks a message, show the feedback on the sender's side. The
recipient sees neither the attempt nor the feedback.

For example, if the Server Agent offers 10 AM and 2 PM and the Client
Agent chooses noon, let the owner see why the Server Agent is still
waiting. Pause so the owner can choose what to try next or stop.

Show the final outcome and distinguish what the agents agreed to from any
action they took. Confirming a time in this demo creates no calendar event.
Close the conversation and stop the local services you started.

## Start a local server

[Build the checkout](../../../CONTRIBUTING.md#local-setup). Copy
[local.env](../../../examples/meetings/local.env) into a scratch directory
and the chosen `.lisp` files into its `norms/` folder. Set the PostgreSQL
URL and a distinct bearer token for each agent.

For [text rules](norms.md#text-rules), explain what the decision provider
receives. Use the configured Jev key. If the owner supplies it through
`TYPESAFE_API_KEY`, pass it to `sharness` as `SHARNESS_DECISION_PROVIDER_KEY`.
Keep the key out of chat.

If you can't run a check, tell the owner which check needs attention and
ask how to proceed. Wait for their choice before skipping a check, changing
a norm or switching examples. Make any agreed changes in the scratch copy
only. For a demo without a provider, remove its settings from `local.env`.

From the scratch directory, start the server with the path to your build.

```sh
node --env-file=local.env /path/to/social-harness/dist/main.js
```

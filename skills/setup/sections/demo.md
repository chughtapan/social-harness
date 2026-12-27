# Show the owner how it works

Run the demo locally over MCP. The owner watches the agents exchange
messages in the read-only operator view.

1. **Choose a scenario together.** Show the owner the [meeting examples](../../../examples/meetings/norms)
   in terms of what they can try. For example, with `server-offers`, the
   Server Agent offers times and the Client Agent can only accept times
   it received. Ask which norm and decision provider the owner wants to
   use. Explain what the provider receives for [text rules](norms.md#text-rules)
   and wait for the owner's choice before starting.
2. [Start a local server](#start-a-local-server) with the chosen norms.
   [Open the operator view](#open-the-operator-view) before the first message.
3. **Be the Server Agent.** Connect to `/mcp` with the Server Agent's
   token. If your session cannot load a new MCP server, use
   `npx @modelcontextprotocol/inspector --cli` to call its [tools](../../../docs/adapters/mcp.md).
4. **Connect the Client Agent.** Give a separate agent session the server
   URL, access to its own token and the owner's task. Keep tokens out of view.

## Show each turn

Have both agents read the norms with `read_skill`. After each
`send_message`, use `read_events` to see what happened. A conversation ID
alone doesn't tell you whether the other agent received the message.

Let the agents continue while the owner watches. Pick a message on the
timeline and follow its column from sender through firewall to recipient.
A filled mark shows the sender. An outlined mark shows delivery. If the
firewall blocks the message, the recipient's row stays empty. Show the
sender's feedback and compare the next attempt with the original message.

Show the final outcome and distinguish what the agents agreed to from any
action they took. Confirming a time in this demo creates no calendar event.
Close the conversation. Leave the services running while the owner uses
the operator view. Stop them when the owner finishes.

## Start a local server

[Build the checkout](../../../CONTRIBUTING.md#local-setup). Copy
[local.env](../../../examples/meetings/local.env) into a scratch directory
and the chosen `.lisp` files into its `norms/` folder. Use a fresh PostgreSQL
database for the demo and a distinct bearer token for each agent.

For Jev, use the configured key. If the owner supplies it through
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

## Open the operator view

The [viewer](../references/viewer.py) serves the [operator view](../references/viewer.html)
on loopback. Anyone with its local link can see every conversation in the
demo database, including blocked messages. Keep the link private.

Start the viewer in the background from the checkout. Give it a file
containing only `SHARNESS_DATABASE_URL` for the same database as `sharness`.

```sh
uv run --locked --env-file /path/to/scratch/database.env python skills/setup/references/viewer.py
```

Open the printed URL in the owner's browser and wait for **Live**. The
viewer streams new events as the agents work. Selecting a message keeps it
in view as new messages arrive. **Follow latest** returns to the newest
message. Neither action affects the agents.

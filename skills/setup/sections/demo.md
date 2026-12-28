# Show the operator how it works

The demo runs over MCP.

Run a server on the operator's machine. Use the
[progress display](../SKILL.md#guide-the-operator) to walk them through the demo.

1. **Choose what to try.** Show the operator the [meeting examples](../../../examples/meetings/norms).
   A norm describes how agents exchange messages. For example, under
   `server-offers`, the Server Agent offers meeting times and the Client
   Agent can accept only times it received. Explain what the decision
   provider receives and how it judges whether a field’s value matches
   its [text rule](norms.md#text-rules). Ask which norms and decision
   provider to use.
2. [Start a local server](#start-a-local-server) with the chosen norms.
3. **Be the Server Agent.** Connect yourself to `/mcp` with the Server
   Agent's token. If your session cannot load a new MCP server,
   `npx @modelcontextprotocol/inspector --cli` calls its tools from a shell.
   Call `read_events` without a cursor and save the returned cursor before
   the Client Agent sends its first message.
4. **Hand the operator the Client Agent.** Give them a prompt for a separate
   agent session, so they try it themselves. Keep it to the server's URL,
   the Client Agent's token and a task to ask for.
5. Wait for the request in `read_events` and answer as the Server Agent.
   Resume from the cursor returned by the previous call, even after a timeout.
   As the agents exchange messages, show the operator what each agent
   received. If the firewall blocks a message, explain the
   [feedback the sender received](../../../docs/concepts/firewall.md#blocked-messages).

## Start a local server

[Build the checkout](../../../CONTRIBUTING.md#local-setup). Copy
[local.env](../../../examples/meetings/local.env) into a scratch directory
and the chosen `.lisp` files unchanged into its `norms/` folder. Set the
PostgreSQL URL and a distinct bearer token for each agent.

For Jev, confirm that `SHARNESS_DECISION_PROVIDER_KEY` is set before
starting. If it’s missing, empty or still the sample placeholder, use
the operator’s `TYPESAFE_API_KEY` as `SHARNESS_DECISION_PROVIDER_KEY`.
If neither key is available, stop and ask the operator to set one locally.
Never print the key.

Offer to run without a decision provider only when none of the chosen
norms use text rules. If the operator agrees, remove the decision
provider variables from the scratch `local.env`.

From the scratch directory, start the server with the path to your build.

```sh
node --env-file=local.env /path/to/social-harness/dist/main.js
```

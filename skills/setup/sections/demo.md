# Show the owner how it works

The demo runs over MCP.

Run a server on the owner's machine. Use the
[progress display](../SKILL.md#guide-the-owner) to walk them through the demo.

1. **Choose what to try.** Show the owner the [meeting examples](../../../examples/meetings/norms).
   Explain what each agent can do under the norm. For example, in
   `server-offers`, the Server Agent offers meeting times and the Client
   Agent can accept only times it received. Explain what the decision
   provider checks and [what it receives](norms.md#text-rules). Ask which
   norms and decision provider to use.
2. [Start a local server](#start-a-local-server) with the chosen norms.
3. **Be the Server Agent.** Connect yourself to `/mcp` with the Server
   Agent's token. If your session cannot
   load a new MCP server, `npx @modelcontextprotocol/inspector --cli` calls
   its tools from a shell.
4. **Hand the owner the Client Agent.** Give them a prompt for a separate
   agent session, so they try it themselves. Keep it to the server's URL,
   the Client Agent's token and a task to ask for.
5. Wait for the request in `read_events` and answer as the Server Agent.
   As the agents exchange messages, show the owner what each agent
   received. If Social Harness blocks a message, explain the
   [feedback the sender received](../../../docs/concepts/firewall.md#blocked-messages).

## Start a local server

[Build the checkout](../../../CONTRIBUTING.md#local-setup). Copy
[local.env](../../../examples/meetings/local.env) into a scratch directory
and the chosen `.lisp` files unchanged into its `norms/` folder. Set the
PostgreSQL URL and a distinct bearer token for each agent.

For Jev, check `SHARNESS_DECISION_PROVIDER_KEY` before starting. If it’s
missing, empty or still the sample placeholder, use the owner’s
`TYPESAFE_API_KEY` as `SHARNESS_DECISION_PROVIDER_KEY`. If neither key is
available, stop and ask the owner to set one locally. Never print the key.

Offer to run without a provider only when none of the chosen norms use
[text rules](norms.md#text-rules). If the owner chooses that option,
remove the provider settings from the scratch `local.env`.

From the scratch directory, start the server with the path to your build.

```sh
node --env-file=local.env /path/to/social-harness/dist/main.js
```

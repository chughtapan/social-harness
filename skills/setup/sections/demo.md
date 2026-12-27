# Show the owner how it works

The demo runs over MCP.

Run a server on the owner's machine and walk them through it. Explain each
step as you do it, and let the owner choose what to try.

1. **Choose what to try.** Show the owner the [meeting examples](../../../examples/meetings/norms)
   and choose the norms to try together.
2. [Start a local server](#start-a-local-server) with the chosen norms.
3. **Be the Server Agent.** Connect yourself to `/mcp` with the Server
   Agent's token and wait in `read_events`. If your session cannot
   load a new MCP server, `npx @modelcontextprotocol/inspector --cli` calls
   its tools from a shell.
4. **Hand the owner the Client Agent.** Give them a prompt for a separate
   agent session, so they try it themselves. Keep it to the server's URL,
   the Client Agent's token and a task to ask for.

## Start a local server

[Build the checkout](../../../CONTRIBUTING.md#local-setup). Copy
[local.env](../../../examples/meetings/local.env) into a scratch directory
and the chosen `.lisp` files into its `norms/` folder. Set the PostgreSQL
URL and a distinct bearer token for each agent.

For [text rules](norms.md#text-rules), set the owner’s Jev key. Without a
key, remove the provider settings. For a demo only, you can also remove
the descriptions on string, list and record fields from the scratch copies.
Tell the owner which checks this omits. For enforcement, keep the norms
intact. The firewall blocks messages that require a provider when none is
configured.

From the scratch directory, start the server with the path to your build.

```sh
node --env-file=local.env /path/to/social-harness/dist/main.js
```

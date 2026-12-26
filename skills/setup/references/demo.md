# Show the owner how it works

The demo runs over MCP.

Run a server on the owner's machine and walk them through it. Explain each
step as you do it, and let the owner choose what to try.

1. **Choose what to try.** Read `skills/setup/references/norms.md` for how norms work, show
   the owner the examples in `examples/meetings/`, and decide with them what
   to try.
2. **Start a server.** `examples/meetings/local.env` lists the environment
   variables that run one on loopback: fill in a bearer token for the server
   agent and one for a client. It reads norms from the `norms` folder of the
   working directory, so copy it and the norms you chose to a scratch folder
   and run `node --env-file=local.env` on `sharness` from there. The server needs a PostgreSQL
   database. A field's `:description` is a rule in prose, checked by Jev,
   which needs the owner's API key. Without a key, remove the
   `SHARNESS_DECISION_PROVIDER_*` lines and the `:description` of each
   string, list and record field, and tell the owner which rules that drops.
3. **Be the server agent.** Connect yourself to `/mcp` with the server
   agent's token and wait in `read_events`. If your session cannot
   load a new MCP server, `npx @modelcontextprotocol/inspector --cli` calls
   its tools from a shell.
4. **Hand the owner the client.** Give them a prompt for a separate agent
   session, so they try it themselves. Keep it to the server's URL, the
   client's token and a task to ask for.

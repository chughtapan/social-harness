# Start a PAP Server

[`pap-server.ts`](../references/pap-server.ts) is a PAP Server for one
Server Agent that nothing serves yet. It is built on the TypeScript PAP SDK,
`@datalayer/personal-agent-protocol`, which publishes the discovery document
at `/.well-known/poppy.json`, serves the conversations endpoint at
`/poppy/conversations`, verifies the Session JWT of each request and records
each conversation.

## Run the reference

Copy the file into a folder and replace the body of `respond` with a call to
the Server Agent. Install the SDK there, in a package of type `module`:

```sh
npm init -y && npm pkg set type=module && npm install @datalayer/personal-agent-protocol
```

Run `node pap-server.ts` with Node 24. The server reads these environment
variables once, when it starts.

| Variable | Holds |
| --- | --- |
| `PAP_DOMAIN` | The public HTTPS host Client Agents use for the server, such as `agent.example.com`, without a scheme or a path. |
| `PAP_PORT` | The port the server listens on. |
| `PAP_NAME` | The name of the owner, published in the discovery document. |
| `PAP_DESCRIPTION` | What the Server Agent can help with, published in the discovery document. |

The server listens for plain HTTP. Terminate TLS in front of it and route
`https://<PAP_DOMAIN>/` to `PAP_PORT`. `PAP_DOMAIN` must be the host Client
Agents name: the SDK checks each Session JWT against `https://<PAP_DOMAIN>`
and ignores the `Host` header, so a request signed for another host is
refused. The server fetches each Client Agent's metadata document and key
set over HTTPS, so it needs outbound HTTPS, and it refuses a Client Agent
whose host resolves to a private address.

## Limits

Conversations and Sessions are kept in the SDK's `MemoryCompanyStore`, in
the server's process, and are lost when it stops. To keep them, implement
the SDK's `CompanyStore` interface and contribute it at `CompanyStores`
beside the agent. Run one process until you do.

The server has no OAuth issuer, so no user signs in and `respond` learns
which Client Agent wrote (`turn.clientId`), never which account. It offers
no scopes, no operations that need approval, no feedback endpoint and no web
browsing.

The server does not connect the Server Agent to Social Harness. Put the
[proxy](proxy.md) in front of it for that. For full enforcement, also wrap
the agent and the service with the [hook](hook.md).

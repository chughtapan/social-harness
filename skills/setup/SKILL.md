---
name: setup
description: Install Social Harness for a PAP server, check an existing deployment, or show the owner agent activity in Grafana. Also use for hosting a server with MCP or trying the meeting demo.
---

# Set up Social Harness

The owner's PAP server sends client messages and server replies to Social
Harness. Social Harness checks each message and returns a firewall decision.
The owner can see agent activity and decisions in Grafana.

If the owner wants to host a server with MCP or try the meeting demo,
follow [Host a server with MCP](references/host.md) instead.

## Choose where to run Social Harness

Reuse an existing deployment when possible. If the target is unclear, ask
where the PAP server runs. Choose an address it can reach.

- For a PAP server on this machine, use Docker Compose from the repository
  root. Create `.env` from `.env.example` only if missing. Run
  `docker compose up -d`. Use the published addresses from `docker compose ps`.
  The defaults are `http://localhost:4319` for Social Harness and
  `http://localhost:3000` for Grafana.
- For Railway, use the [deployment template](https://railway.com/deploy/Ae6BsT)
  in the owner's workspace. Use the service URLs for `sharnessd` and Grafana.

The default configuration accepts nonempty text under the built-in
`message` norm. It needs no decision provider.

## Check the installation

Confirm that PostgreSQL, `sharnessd` and Grafana are running. An unauthenticated
`POST /pap/messages` should return `401`. Grafana can take a few minutes to initialize.
Wait for its `GET /api/health` to report `database: ok`, then sign in as `admin`
with `GF_SECURITY_ADMIN_PASSWORD`. Verify that the Social Harness dashboard
loads and can query PostgreSQL.

Give the owner the full `POST /pap/messages` URL, the dashboard link and
the location of `SHARNESS_PAP_API_KEY`. Compose reads both credentials from
`.env`. Railway lists each credential in its service's **Variables** tab.

## Connect an existing server

In shadow mode, the server delivers messages without waiting for or applying
the firewall's decision. A `blocked` decision shows what the firewall would
have stopped. Neither agent receives firewall feedback.

To enable shadow mode, find where the server records client messages and
final replies. If it doesn't already forward them, copy them to
[`POST /pap/messages`](https://github.com/chughtapan/social-harness/blob/main/docs/adapters/pap.md#post-papmessages)
in conversation order. See the [meeting request example](references/shadow.md).

Confirm that Grafana shows both directions of a new exchange. If you can't
connect the server, tell the owner what's missing.

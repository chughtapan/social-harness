---
name: setup-server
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
  `docker compose up -d`. Social Harness listens at `http://localhost:4319`
  and Grafana at `http://localhost:3000`.
- For Railway, use the [deployment template](https://railway.com/deploy/Ae6BsT)
  in the owner's workspace. Use the service URLs for `sharnessd` and Grafana.

The default configuration accepts nonempty text under the built-in
`message` norm. It needs no decision provider.

## Check the installation

Confirm that PostgreSQL, `sharnessd` and Grafana are running. An unauthenticated
`POST /pap/messages` should return `401`. Open Grafana as `admin` with
`GF_SECURITY_ADMIN_PASSWORD` and verify that the Social Harness dashboard loads.

Give the owner the full `POST /pap/messages` URL, the dashboard link and
the location of `SHARNESS_API_KEY`. Compose reads both credentials from
`.env`. Railway lists each credential in its service's **Variables** tab.

If the PAP server already sends messages, check the dashboard for activity
in both directions. Otherwise, report that traffic is still unverified.

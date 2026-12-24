---
title: Setup
description: Connect your PAP Server to Social Harness and see agent activity in Grafana.
---

Your PAP Server sends Social Harness a copy of each client message and server reply. The Client Agent connects to your server as usual.

## Deploy

Both options start Social Harness (`sharnessd`), PostgreSQL and Grafana.

### Railway

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/Ae6BsT)

Railway connects the three services and generates their credentials. Use the public URL of `sharnessd` as the endpoint and copy `SHARNESS_API_KEY` from its **Variables** tab.

### Docker Compose

```sh
git clone --branch setup-social-harness https://github.com/chughtapan/social-harness
cd social-harness
cp .env.example .env
docker compose up -d
```

For a PAP Server running on the same machine, use `http://localhost:4319` as the endpoint. The [example environment file](https://github.com/chughtapan/social-harness/blob/setup-social-harness/.env.example) sets three local credentials.

| Variable | Used by |
| --- | --- |
| `SHARNESS_API_KEY` | The PAP Server to call Social Harness |
| `POSTGRES_PASSWORD` | Social Harness and Grafana to connect to PostgreSQL |
| `GF_SECURITY_ADMIN_PASSWORD` | The Grafana `admin` account |

## Connect your PAP Server

Copy [`pap.ts`](https://github.com/chughtapan/social-harness/blob/setup-social-harness/examples/pap.ts) into your TypeScript server. Pass the endpoint and API key to `connectPapServer` once. Call the returned function before delivering each client message and before publishing each server reply.

```ts
import { connectPapServer } from "./pap.ts";

const check = connectPapServer({ endpoint, apiKey });
```

Use the same conversation ID in both directions. For an incoming message, pass the verified Session with `iss`, `sub` and `agent_id`.

```ts
const incoming = await check({
  conversationId, id: requestId, sender: session, message,
});
```

For a reply, use the server’s message ID.

```ts
const outgoing = await check({
  conversationId, id: replyId, sender: "server", message: reply,
});
```

By default, `check` returns `{ type: "shadow" }` immediately. Continue delivery while the adapter submits the copy asynchronously.

Set `mode: "enforce"` in `connectPapServer` to wait for the firewall. In this mode, deliver only messages with an `"allowed"` result. For a `"blocked"` result, return the feedback to the sender.

## Open Grafana

Open the Grafana service URL on Railway or [localhost:3000](http://localhost:3000) with Compose. Sign in as `admin` with `GF_SECURITY_ADMIN_PASSWORD` from Grafana’s **Variables** tab or your `.env` file.

The **Social Harness** dashboard opens automatically. Choose a time range to see active client agents, users, conversations, messages in each direction, firewall decisions and monitoring alerts. **Client agent activity** shows which agents sent messages and how many the firewall blocked.

## Configuration

The [default configuration](https://github.com/chughtapan/social-harness/blob/setup-social-harness/deploy/settings.json) enables PAP, the built-in `message` norm and the norm rule. Either agent can send text. No decision provider is required.

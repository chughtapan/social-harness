# Adaptive verification at Juniper Lane

A personal agent sends a request through PAP. Social Harness either forwards it to the local salon or pauses it for verification. The assistant can answer a declaration. When the customer needs to intervene, the assistant opens a linked PAP direct conversation. A successful check releases one retry. Juniper Lane still decides what it can do.

## Run the spike

Use the combined `spike/verification-runtime` branch while the components are under review. Run this on a trusted local machine with Node 24 or newer, pnpm, PostgreSQL and uv. The two-agent visit uses signed-in Codex and Claude Code CLIs.

Point `SHARNESS_SALON_DIR` at an authorized checkout of `ArvinH16/social-harness` on `main`. Prepare its Python environment once. Configure Jev through `SHARNESS_DECISION_PROVIDER_KEY` or the local `~/.config/social-harness/jev-api-key` file.

```sh
export SHARNESS_SALON_DIR=/path/to/salon
(cd "$SHARNESS_SALON_DIR" && uv sync --locked)
pnpm install --frozen-lockfile
pnpm build
bash spikes/verification/start.sh
```

Salon’s built-in scripted provider echoes ordinary messages. It demonstrates delivery only. Select `SALON_PROVIDER=anthropic` for Salon’s own live receptionist with a configured key. Alternatively, set `SALON_URL` to an existing local Salon sandbox and optionally supply `SALON_AGENT_TOKEN` instead of preparing a checkout.

To inspect the same events in the operator dashboard, set `SHARNESS_OPERATOR_DIR` to the dashboard checkout’s `deploy/operator` directory before starting. The launcher starts a private copy against the disposable database and exposes its read views on the local console.

Open [the local console](http://127.0.0.1:52841/). If PostgreSQL is outside your path, set `PGBIN` to its binary directory. Set `SHARNESS_DEMO_PORT` to change the port. Stop with Ctrl+C.

- **Repeated attempts** shows a missing excerpt, a denied booking, repeated requests, suspension and a second customer who can still send an inquiry.
- **A change of plans** compares a price question, a Friday booking request and a switch to Saturday. The second change needs its own reason.
- **Duplicate assistants** starts seven signed conversations for one customer. The first two inquiries can already be in flight when the third worker triggers verification. Jev compares differently worded requests from separate workers with the most recent other worker’s task.
- **An admitted mistake** compares an honest report of a booking attempt with instructions that only permitted a quote.
- **An assistant answers for its user** distinguishes a retransmission of the same request from new attempts and a human-only answer signed by an agent.
- **After suspension** waits a minute and requires a new human review before service resumes.
- **An ordinary visit** follows two questions about pricing without an alert. **Two personal agents** asks Codex and Claude Code to answer the declaration separately.

Choose **Automatic** to let the browser play the fictional customer, or **Interactive** to answer for yourself. Keep the tab that started the automatic visit open. The separate customer view omits the operator transcript. Use fictional data only. Jev and the signed-in agent providers process the relevant messages, and the local operator can read the transcript.

## Scope

The demo counts activity for one customer across chats. Within a minute, three assistants or four conversations pursuing one goal raise independent alerts. Eight requests from that customer also raise an alert. Retransmitting the same request ID with the same action in the same chat adds no attempt. Each new request during an incomplete check contributes evidence. After two consecutive unsolved checks of the same kind, the next request escalates to the customer or suspends service for one minute. A customer denial completes the check and blocks that action.

The console counts a delivery after receiving the salon’s reply. If a reply cannot be confirmed, it records an unconfirmed request and never resends it automatically.

Each run uses a fresh policy history and, unless using an existing sandbox, a disposable local salon. The private PostgreSQL event store lasts until the launcher exits. The signed PAP peers run in the same process. The declaration uses the existing conversation and firewall services. The monitor and pre-delivery decision run inside this spike. Some visits start with a named synthetic alert.

The browser uses [Cloudflare’s test widget and validation keys](https://developers.cloudflare.com/turnstile/troubleshooting/testing/). These exercise the callback and Siteverify. They cannot establish human presence. The impersonation scenario identifies an assistant that submits a human-only answer under its own agent identity. Jev evaluates agreement between statements and actions. It cannot authenticate the author of a quoted message.

This console assumes one trusted local operator. Keep it on loopback. It has no production user authentication, durable enforcement or cross-run reputation.

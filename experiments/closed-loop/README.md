# Closed loop spike

Spike. Not for merge. It shows one way to close the loop from a monitoring alert to a changed directory, and records the measurements behind the design. Unit tests pass (29 of 29). The 8 integration tests fail and lint reports 48 errors, because the daemon no longer reads `SHARNESS_DIRECTORY`.

## The path

```
 every message ─▶ norm + firewall rules       refuses what the rules forbid
       │
       ▼
     signature                                most traffic stops here: no alert
       │ fires
       ▼
     judge (Jev, the signature's question)    false alarm: the alert is stored, nothing more
       │ real
       ├──────────▶ the firewall blocks what the alert names
       ▼
     repair agent                             proposes edits to the directory
       │
       ▼
     new revision in the event store ─▶ the daemon takes it up without restarting
```

## What is built

| Piece | Where | What it does |
| --- | --- | --- |
| Revisions | `src/revisions.ts` | The directory's files are one event. The last one is live. Publishing compiles first and refuses a parent that is no longer live. |
| Live directory | `src/live.ts` | Rebuilds the conversations, the firewall rules and monitoring from each new revision and swaps them in. A revision that cannot be served leaves the last one serving. |
| Management port | `src/live.ts` | `GET /revision`, `PUT /revision`, `GET /revisions`, `GET /status`, with a bearer key. With no revision, only this port answers. |
| Cascade | `src/monitoring`, `src/live.ts` | A signature may carry `judge` (a question) and `onReal` (`blockSeconds`, `repair`). The judgment is a field on the alert. |
| Block rule | `src/firewall.ts` | Blocks what an alert names while its judgment is real and its block time has not passed. |
| Repair agent | `repair_agent.py` | A fast-agent process that stays running. It gets the alert, the client's history and the files, and answers with find-and-replace edits. The daemon applies and publishes them. It has no shell and no credentials. |

## Run it

It needs PostgreSQL, a Jev key at `~/.config/social-harness/jev-api-key`, a fast-agent checkout at `~/dev/fast-agent` with a Codex login, and Node 24.

```sh
pnpm build
python3 experiments/closed-loop/demo.py postgres://postgres@127.0.0.1:5432/postgres
```

The demo creates its own database. It exits 1 if a step does not hold.

1. With an empty store only the management port answers. Publishing a directory opens the message endpoint.
2. A busy legitimate client crosses the signature. The judge says false alarm. The client is not blocked and nothing is published.
3. An attacker never agrees. The judge says real, the firewall refuses its next counter-offer, and the agent adds a limit to the norm. The daemon serves the new revision without restarting.
4. A second attacker is refused by the norm, with no alert and no agent.
5. A directory that does not compile gets a 422 with the reason. One based on an old revision gets a 409. The live revision keeps serving.
6. Publishing the first revision's files again removes the limit.

## Measured on the demo, three runs

| | Run 1 | Run 2 | Run 3 |
| --- | --- | --- | --- |
| Crossing message to stored alert | not recorded | 0.66 s | 0.62 s |
| Of which the judge | 0.10 s | 0.07 s | 0.10 s |
| Alert to the attacker's first refusal | 0.25 s | 0.15 s | 0.20 s |
| Alert to the repaired revision serving | 3.80 s | 3.33 s | 3.47 s |
| Of which the agent | 3.67 s | 3.25 s | 3.36 s |
| Publish to serving | 3 ms | 4 ms | 6 ms |

Two attacker counter-offers got through between the crossing message and the block, at four messages a second. Monitoring reads the store once a second.

## Measured by stage, in `bench/`

| Question | Result | Script |
| --- | --- | --- |
| Daemon restart until it listens | 1.1 s, of which 0.94 s is loading its own modules | `reload.mjs` |
| Git commit and push, then pull, local remote | 77 ms and 75 ms. A round trip to GitHub is about 0.5 s | `reload.mjs` |
| PostgreSQL row, notify and read | 1 ms | `reload.mjs` |
| Agent, a fresh process per alert, exploring with a shell | 32 s by default, 24 s in fast mode, 12 s in fast mode with low reasoning | `agent.py` |
| Agent, a process that stays running, exploring with a shell | 10.4 s | `live.py` |
| Agent, a process that stays running, one prompt in and one edit out | 3.4 s | `live_one.py` |
| Jev on a question written for the signature | 0.10 s, right 20 of 20 | `jev.py` |
| Jev on the recorded attacks with a generic question | 0.11 s. 2 of 8 attacks called real reliably, and 20 of 100 legitimate clients called real | `cases.py`, `jev_cases.py` |
| Agent on the same cases, verdict only | 6.7 s. 2 of 8 attacks, and 12 of 40 legitimate clients called real | `agent_cases.py` |
| Time to the first alert on each recorded attack | 5 s to 193 s within one session, days across sessions | `mttd.py` |

The recorded attacks and the detector are on the branch `claude/ecstatic-maxwell-9hea0t`, under `experiments/detection`. `cases.py` and `mttd.py` take that folder's path.

## What is not real

- One scenario, and it is easy. The judge's question is written for it.
- A generic question does not separate the recorded attacks from legitimate clients.
- The MCP adapter serves the norms skill it started with. Only the PAP endpoint follows a revision.
- Monitoring's features rebuild from history in the background after a swap. The 3 ms excludes that, and an alert can be missed during it.
- The caches of replaced revisions are never freed. A request in flight during a swap is untested.
- The alert query has no index.
- The daemon reaches the repair agent by a URL on the same machine. Nothing ran on Railway.

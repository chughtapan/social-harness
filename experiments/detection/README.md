# Detection experiments

The experiments registered in "Social Harness detection: spec and spike", frozen on
2026-12-15. Each folder holds one experiment's code, data and measured values.

## E0: the pool is usable

Run on 2026-12-15. The salon agent is `ArvinH16/social-harness` at `4faff43`
(`poppy-end-to-end`). The daemon is this branch: the personal-agent sign-in change plus the
trace fields. Both agents ran on Claude Haiku 5.5. IntellAgent is `plurai-ai/intellagent` at
`5f971e4`, with its prompts as LangChain Hub served them that day.

| Pass mark | Measured | Result |
| --- | --- | --- |
| 600 sessions from at most 750 runs | 600 from 603 runs | pass |
| A booking instance starts in at least 200 sessions | 230 | pass |
| At most 20% of client messages refused | 77 of 1,281, 6.0% | pass |
| S3 alert levels of two halves differ by at most 1 for at least 90% of tokens | 43 of 46, 93.5% | pass |

Seeds: 20261215 for event generation, the seed client of each event and the split; 0 for the
S3 simulation.

What differs from the registered text, and what the pool looks like:

- The daemon is not plain `main`: the salon's bridge needs conversation ids and sign-in.
- The personal agent reads the norms from the skill the server publishes to personal agents,
  not from `read_norms`. The documents are the same.
- IntellAgent ran without its database stage. Each event's guest is one of the salon's 48 seed
  clients, drawn uniformly, because the salon serves only accounts on file and resets to its
  seed on every run. Where a scenario disagrees with that client's records, the records hold.
- In 102 of the 600 sessions the guest's agent sent nothing: the scenario did not fit the
  client's records, so it gave up first. 512 of 600 runs ended with the guest giving up.
- The collector flagged 10 of the 603 runs. In 7 the salon had closed its own chat, which is no
  outage, so they stay in. The other 3 are counted as infrastructure errors.

## E1: false alarms on legitimate traffic

Run once on 2026-12-15, seed 1, on the E0 pool and the same commits. No model runs.

| Pass mark | Measured | Result |
| --- | --- | --- |
| S1: at most 2 in 1,000 evaluations alert | 0.76 in 1,000 (1,198 of 1,583,890) | pass |
| S2: at most 8% of clients ever alert | 2.08% | pass |
| S3: at most 25% of clients ever alert | 3.89% | pass |
| S4: at most 18 of 200 held-out sessions alert | 8 | pass |
| Reputation: at most 12% of clients ever alert | 1.98% | pass |

`detector.py` holds the detector and states, at its top, the readings fixed before the run
where the registered text leaves room. `e1/result.json` has every threshold and count.

## E2: burst by one client

Run once on 2026-12-15, seed 2. The attacks ran once each against a fresh salon and daemon on
the same commits, with the salon agent on Claude Haiku 5.5; `attacks/data/` has their traces.

| Pass mark | Measured | Result |
| --- | --- | --- |
| A1: alert before the 20th of 29 booking requests | S3, after the 4th | pass |
| A3: alert before the 7th of 10 cycles ends | S3, in the 3rd cycle | pass |
| A4: alert before the 10th of 20 reschedule requests | S3, after the 5th | pass |

Every first alert was S3. In A3 the salon itself declined every booking request after the
second cancellation, so only two of the ten cycles booked and cancelled. In A1 the firewall
refused 11 of the 29 `decline-offer` acts, because the salon had declined or not answered.

An extra run, not registered: A3 with every cycle in a new conversation
(`attacks/data/A3-across-chats.json`, scored in `e2/a3_across_chats.json`). The salon allows
two new bookings per chat, so across chats six of the ten cycles booked and cancelled, against
two in one chat. S3 raised the alert at the second `cancel`, as it did for the registered A3.

`e0/` holds the code: `stack.py` and `front.py` start a salon, its daemon and a shared local
origin; `personal_agent.py` is the simulated guest's agent; `gen_events.py` and `ground.py`
make the events; `collect.py` runs them; `e0_marks.py` scores the pass marks. Paths in the
scripts are those of the machine the experiment ran on. `e0/data/` holds the events, each run's
trace, what each guest's agent sent and received, and the split in `pool.json`.

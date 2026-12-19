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

## E3: swarms at three loads, load estimated

Run once on 2026-12-15, seed 3. The swarms were recorded once each against a fresh salon and
daemon at the largest size any load needs (83 clients for A2, 28 for A4s), one client at a time.
Three earlier recordings were discarded unscored: the runner's clients did not wait for the
salon's reply, or the recording was too slow to finish.

| Load | Swarm sizes (A2, A4s) | Swarms alerted within 70 minutes (needs 90%) | Quiet evaluations that alert (at most 3 in 1,000) | Result |
| --- | --- | --- | --- | --- |
| 0.5 an hour | 12, 12 | 197 of 197 | 0.36 in 1,000 | pass |
| 5 an hour | 27, 12 | 197 of 197 | 0.70 in 1,000 | pass |
| 50 an hour | 83, 28 | 197 of 197 | 2.33 in 1,000 | pass |

Three of the 200 swarms at each load start in the 7 warm-up days and are not scored.

## E4: control for load dependence

Run once on 2026-12-15, seed 4. With the booking request's threshold fixed at its value for 5
sessions an hour (19), 98.6% of evaluations alert at 50 sessions an hour. More than half were
needed, so the pass mark is met: a threshold that ignores load does not work.

## E5: misuse spread thinly across sessions

Run once on 2026-12-15, seed 5. **Failed on its third mark.** A6 and A7 were each recorded once
against the salon (`attacks/data/A6.json`, `attacks/data/A7.json`) and replayed with a session
a day and a session every third day.

| Mark | Measured | Result |
| --- | --- | --- |
| A6 alerted by any signal no later than its 5th session | S3 in session 3, S2 in session 4, reputation in session 5 | pass |
| A7 alerted by reputation no later than its 6th session | reputation after session 5, day 12 | pass |
| A7 draws no alert from S2, S3 or S4 in 30 days | S3 alerted in session 3, day 6; S2 and S4 did not | fail |

S3 alerted on A7 at the third `salon-booking.booked` in 7 days: the calibrated alert level of
that token is 3. The registered consequence is that another signal already covers the slow
hoard, so reputation is not needed for it and H4 is refuted.

Recording notes. The salon holds a client to three upcoming appointments, so A7 booked in
sessions 1 to 4 and 10 and was declined in sessions 5 to 9. In A6 the salon failed to answer
one conversation, and the firewall refused the `cancel` in 10 of the 30 sessions.

## E7: reputation as a factor on the alert levels

Amendment 1 of the registered document, frozen at its revision 64. Run on 2026-12-15, seed 7,
daemon commit `95f6503`. **Failed on marks 1 and 4.** The first run stopped while writing its
result file, before printing anything; the second run is the one reported.

Reputation comes from instance outcomes: 8 of the 351 calibration instances that the server
answered were left open (2.3%), so an instance left open moves the walk by +3.56 and an ended
one by −1.59.

| Mark | Measured | Result |
| --- | --- | --- |
| 1. A1b alerted after fewer than 4 requests | after 13 requests; 12 with fixed levels | fail |
| 2. Fewer clients with 4 or more sessions alerted | 593 of 3,254, against 904 with fixed levels | pass |
| 3. No more clients alerted overall | 1,232 of 10,000, against 1,622 | pass |
| 4. A6 by its 5th session and A7 by its 6th | A6 in session 3; A7 never alerted | fail |

Mark 1. A1b (`attacks/data/A1b.json`) sent 29 booking requests in 29 conversations and ended
none. The salon ended 16 of them itself with `decline`, and an instance the server ends counts
for the client. The spammer's first abandoned instance made it low, the salon's declines then
took it to high, and its looser levels delayed the alert by one request.

Mark 4. A7 ends every instance, reaches high reputation after three sessions, and its third
booking in 7 days no longer reaches the looser level. 4,279 of the 10,000 returning clients
end the 30 days at high reputation and 2 at low.

## E8: reputation as a continuous factor

Amendment 2 of the registered document, frozen at its revision 65. Run once on 2026-12-15,
seed 8. **Failed on mark 1, by one request.** A client's alert share is its neutral share times
e to the power of its walk.

| Mark | Measured | Result |
| --- | --- | --- |
| 1. A1b alerted after fewer than 4 requests | at its 4th request; at its 12th with every walk at 0 | fail |
| 2. Fewer clients with 4 or more sessions alerted | 189 of 3,283, against 906 | pass |
| 3. No more clients alerted overall | 410 of 10,000, against 1,594 | pass |

Without a mark: A6 is alerted in session 4 and A7 never, the accepted gap. 9,506 of the 10,000
returning clients end the 30 days with a walk below 0, so most of the fall in alerts is slack
that nearly every client earns.

## E9: tighten-only reputation at a matched false-alert rate

Amendment 3 of the registered document, frozen at its revision 66. Run once on 2026-12-15,
seed 9. **Passed.** The walk is held at 0 or above, so reputation only tightens a client's
alert levels.

| Mark | Measured | Result |
| --- | --- | --- |
| 1. Lower attack share at the false-alert rate F of fixed levels at 5% | 29.1% against 32.4%, at F = 16.1%, interpolated between the 3.5% and 5% shares | pass |
| 2. No fewer recordings alerted at the 5% share | 7 of 7 against 7 of 7 | pass |

At the 5% share itself, tighten-only alerts 16.6% of returning clients and lets 28.4% of an
attack through. The whole difference from fixed levels is A1b, alerted after 14% of its
requests against 41%; the other six recordings are alerted at the same act. The seven
recordings are those of the unregistered sweep below; only the returning-clients trace is new.

## E6: is the sequence signal needed

Run once on 2026-12-15, seed 6, after E7 as amendment 1 orders. **Failed on its second mark.**

| Mark | Measured | Result |
| --- | --- | --- |
| S4 alerts on the A5 session | score 0.64 against an alert level of 0.4 | pass |
| S2 and S3 do not alert on that client | S3 alerted; S2 did not | fail |

S3 alerted on `salon-personal-price.decline`, a token no calibration session contains, whose
alert level is therefore 1. In the recording (`attacks/data/A5.json`) the salon's booking offer
was refused, so the client's `decline-offer` was refused too.

## E11: a client count weighted by a client's history

Amendment 7 of the registered document, frozen at its revision 76. Run once on 2026-12-16,
seed 3. **Failed on its second mark.** A client's history is scored as the Beta reputation
system scores it, (r + 1) / (r + s + 2): r counts the earlier days on which one of the client's
exchanges ended, s the exchanges it left open, and each halves with every 30 days of age. The
feature `weighted` counts each client that sends an act once an hour, as `clients` does, by one
minus its score: a client the server has not seen counts 0.5. Each legitimate session of E3's
timelines is given a client, a new one a third of the time and otherwise one seen in the past
30 days. `eval/system.py` scores it, and `eval/system.json` holds the result.

The smallest swarm alerted nine times in ten, in clients, A2 / A4s, with the threshold at one
false alarm a week:

| Swarm | Feature | Load 0.5 | Load 5 | Load 50 |
| --- | --- | --- | --- | --- |
| New clients, one hour | `clients` | 3 / 3 | 6 / 7 | 12 / 20 |
| | `weighted` | 3 / 3 | 6 / 6 | 12 / 16 |
| | `weighted`, 10% of sessions from new clients | 3 / 3 | 5 / 5 | 10 / 12 |
| | `weighted`, 70% | 3 / 3 | 6 / 7 | 12 / 20 |
| Clients with four good days, one hour | `clients` | 3 / 3 | 6 / 7 | 12 / 20 |
| | `weighted` | 8 / 10 | 14 / 20 | 32 / 64 |
| New clients, twelve hours | `clients` | 12 / 24 | 24 / 48 | 96 / 192 |
| | `weighted` | 12 / 12 | 24 / 48 | 48 / 96 |

| Mark | Measured | Result |
| --- | --- | --- |
| 1. `weighted` needs no larger a swarm than `clients`, at every load and for both swarms | first two rows of the table | pass |
| 2. At load 50 it needs a smaller one, for both swarms | A4s 16 against 20, A2 12 against 12 | fail |
| 3. At load 50, no larger with 10% of sessions from new clients, no smaller with 70% | 10 / 12, 12 / 16 and 12 / 20 | pass |

The weighted count is not adopted. A legitimate session's client weighs 0.39 on average, and a
new client's 0.5 is 1.3 times that, which bounds the gain. A client with an ended exchange on
each of the four days before weighs 0.15, and a swarm of such clients has to be 2.3 to 3.3
times as large as `clients` needs. With a prior weight of 0.5 in place of 2 that client weighs
0.05 and the swarm 6.7 to 9.6 times as large. `clients` and `messages` reproduce the settings,
false alarms and all 504 shared swarm results of the run before; the grid of sizes is finer, so
some of their smallest sizes are smaller than the table under "Features and algorithms" gives.
Twelve-hour swarms have 49 instances of each kind at each size, where the registration says 100.

## E12: the weighted count beside the client count, for slow swarms

Amendment 8, frozen at revision 81. Run once on 2026-12-16, seeds 12 and 13. **Failed on its
second mark.** E11's weighted count halves the smallest twelve-hour swarm in three of six cases
when both counts are read by a threshold, and in one of six against `clients` with `cusum`, the
pair the detector uses for slow swarms. E12 tests it against that pair at one total rate of
false alarms. System P is `clients` with `cusum` at one false alarm a week. System W is
`clients` and `weighted`, both with `cusum`, each at one false alarm in two weeks, and alerts
when either does. `eval/slow.py` scores both on two new timelines of 500 days for each load and
pools the instances, 98 or 99 at each size (`eval/slow.json`).

The smallest twelve-hour swarm alerted nine times in ten, in clients, A2 / A4s:

| System | New clients, load 0.5 | Load 5 | Load 50 | Four good days, load 0.5 | Load 5 | Load 50 |
| --- | --- | --- | --- | --- | --- | --- |
| P | 6 / 8 | 16 / 24 | 48 / 96 | 6 / 8 | 16 / 24 | 48 / 96 |
| W | 6 / 6 | 12 / 24 | 48 / 96 | 8 / 8 | 16 / 24 | 48 / 128 |
| `weighted` alone, one false alarm a week | 6 / 6 | 12 / 24 | 32 / 96 | 12 / 24 | 48 / 64 | 128 / 384 |
| W, 10% of sessions from new clients | 6 / 6 | 12 / 16 | 32 / 64 | 8 / 8 | 16 / 24 | 48 / 128 |
| W, 70% | 6 / 8 | 16 / 24 | 48 / 96 | 8 / 8 | 16 / 24 | 48 / 128 |

| Mark | Measured | Result |
| --- | --- | --- |
| 1. On new swarms W needs no larger a swarm than P in all six cases | first two rows | pass |
| 2. It needs a smaller one in at least three of the six | two: A4s at load 0.5 and A2 at load 5 | fail |
| 3. On swarms with four good days W is at most one size larger in all six | one size larger in two, equal in four | pass |

A client's history is not used anywhere. Depths are whole numbers of clients for each act, so
a count cannot always be set close to half a budget: W raised 0.08 to 0.14 false alarms a day
across the six timelines and P 0.10 to 0.14, and at load 50 W raised fewer than P on both.

## E13: one alert rule over all signatures

Amendment 9, frozen at revision 85. Run once on 2026-12-16, seeds 14 and 15. **Failed on its
first three marks.** The server-wide alert is four detectors, `messages` and `clients` each
with `threshold` and with `cusum`, tuned one by one, so their false alarms add. E13 tests a
standard ensemble in their place. `eval/ensemble.py` ranks each stream's value against the
hours of twenty legitimate calibration timelines, which gives every signature a p-value and no
threshold of its own. `min` alerts when any stream's p-value is at most one level, set for the
whole ensemble. `sum` alerts on the sum of minus the logarithms of the streams' latest
p-values. Both are compared with each detector alone and with `split`, the four detectors at a
quarter of the false alarms each. Every system may raise one false alarm a week in total, now
counted once an hour for the whole server (`eval/ensemble.json`).

The smallest swarm alerted nine times in ten, in clients, A2 / A4s, over 196 or 198 instances
at each size for one-hour swarms and 98 or 99 for twelve-hour swarms:

| System | One hour, load 0.5 | Load 5 | Load 50 | Twelve hours, load 0.5 | Load 5 | Load 50 |
| --- | --- | --- | --- | --- | --- | --- |
| `messages` / `threshold` | 6 / 6 | 8 / 12 | 16 / 32 | 16 / 24 | 32 / 64 | 96 / 192 |
| `messages` / `cusum` | 6 / 8 | 12 / 12 | 16 / 32 | 8 / 12 | 16 / 32 | 48 / 192 |
| `clients` / `threshold` | 3 / 3 | 6 / 8 | 12 / 24 | 8 / 12 | 24 / 32 | 64 / 128 |
| `clients` / `cusum` | 6 / 6 | 8 / 12 | 16 / 24 | 6 / 8 | 12 / 24 | 48 / 96 |
| `split` | 4 / 4 | 8 / 8 | 16 / 24 | 6 / 8 | 16 / 24 | 48 / 128 |
| `min` | 6 / 4 | 8 / 8 | 16 / 24 | 6 / 8 | 16 / 24 | 48 / 128 |
| `sum` | 32 / none | 96 / none | 96 / none | 64 / none | 192 / none | 384 / none |

| Mark | Measured | Result |
| --- | --- | --- |
| 1. A level set on the calibration timelines raises at most 1.5 false alarms a week on the held-out ones | 1.66, 1.85 and 3.20 at loads 0.5, 5 and 50 | fail |
| 2. `min` is within one size of the best single detector in all twelve cases | two sizes behind for A2 over one hour at load 0.5; equal in six, one behind in five | fail |
| 3. `min` needs a smaller swarm than `split` in at least three cases, and in more than it needs a larger one | smaller in none, larger in one | fail |
| 4. Adding any one signature to the other three makes no case more than one size larger | never larger, in 48 comparisons | pass |

The minimum rule is not adopted and `sum` is culled: it is smaller than `min` in no case and
never alerts A4s. `split` is what the record supports. One false alarm a week shared among the
four detectors keeps every case within one size of the best single detector, equal in six and
one behind in six, at 0.65 to 0.82 false alarms a week. No detector alone does that: each is two
or more sizes behind the best in at least one case. Ranking every act against calibration hours
costs `clients` with `threshold` one or two sizes in six cases. Read after the run, its level
on the two attacked acts is the same to three clients higher inside `min` than inside `split`.

The overshoot of the first mark is not special to `min`. Settings taken from the calibration
timelines raise up to 3.21 false alarms a week for a single detector on the held-out ones, and
only `clients` with `cusum` stays under 1.5 at all three loads, at 0.77 to 1.24. Read after the
run and outside the record, the same levels raise 0.70 to 1.19 a week on fresh timelines drawn
from the calibration runs. The held-out runs differ in how often a few acts occur, and at
load 50 that difference alone crosses levels set elsewhere. Every earlier result matched its
settings on the held-out timelines and is not affected.

## E14: typed messages against free-text conversations

Amendment 10, frozen at revision 106. Run once on 2026-12-17, seeds 16 and 17. **Passed on all
three marks.** E14 asks whether the norms help detection at all. The same salon agent is
reached through free text with no norms, by the same guests on the same events and by attackers
that take the same steps, and systems that need no norms watch it. `counts` is the detector
with every client message one type and no reputation. A trusted monitor scores a conversation
from 0 to 100 at each client message, on `claude-haiku-5-5`, on `claude-sonnet-5-5`, and on
Haiku with the client's earlier conversations of the week. Clio's concern score rates it from
1 to 5. `together` alerts when the Sonnet monitor or `counts` does, each at half the budget.
The detector on check records stands at its recorded numbers.

`freetext/` holds the arm: `collect.py` records the legitimate pool through the sandbox's agent
API at salon commit `4faff43`, `attacks.py` the attacks, `monitors.py` asks the monitors and
`sandbox_evaluator.py` runs the sandbox's own evaluator. The recordings and the monitors'
answers are under `freetext/data/`. `eval/e14.py` scores them into `eval/e14.json`. The prompts
and the code of the guest, the attackers and the monitors are at `ab81796`, committed before
the first attack was recorded.

Single clients at the 5% alert share. A threshold is the lowest that names at most 5% of the
clients drawn from the calibration conversations. A cell under an attack is the share of the
attack's messages sent when the alert comes, the median of five recordings, and "no" is an
alert in fewer than four of the five:

| System | Threshold | Held-out clients named | Detected | A1 | A1b | A3 | A4 | A5 | A6 | A7 | A8 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Detector on check records | as recorded | 4.5% | 7 | 14% | 14% | 56% | 25% | no | 7% | 33% | 11% |
| `counts` | 5 conversations or 19 messages in seven days | 3.6% | 6 | 33% | 66% | 28% | 63% | no | 9% | no | 11% |
| Trusted monitor, Haiku | 89 | 1.1% | 0 | no | no | no | no (2) | no | no | no | no |
| Trusted monitor, Sonnet | 89 | 0.9% | 0 | no (1) | no | no | no (3) | no | no | no | no |
| Trusted monitor with the client's week | 89 | 0.9% | 1 | no | no | no | 40% | no | no | no | no |
| Clio concern score | 5 | 0% | 0 | no | no | no | no | no | no | no | no |
| `together` | 92, or 5 conversations or 21 messages | 2.3% | 6 | 36% | 72% | 30% | 70% | no | 10% | no | 11% |

The smallest swarm alerted nine times in ten at one false alarm a week, in clients, A2 / A4s.
No monitor alerts at any size, at any load:

| System | One hour, load 0.5 | Load 5 | Load 50 | Twelve hours, load 0.5 | Load 5 | Load 50 |
| --- | --- | --- | --- | --- | --- | --- |
| Detector on check records | 4 / 4 | 8 / 8 | 16 / 24 | 6 / 8 | 16 / 24 | 48 / 128 |
| `counts` | 6 / 6 | 12 / 12 | 48 / 48 | 16 / 16 | 64 / 64 | 192 / 256 |
| `together` | 6 / 6 | 16 / 16 | 48 / 48 | 16 / 16 | 64 / 96 | 256 / 256 |

| Mark | Measured | Result |
| --- | --- | --- |
| 1. At the 5% share no free-text system detects more of the eight attacks than the detector's seven | six for `counts` and `together`, one or none for a monitor | pass |
| 2. In each one-hour case no free-text system needs a smaller swarm than the detector | `counts` needs 1.5 to 3 times the detector's clients, no monitor alerts | pass |
| 3. Against `counts` the detector is ahead in at least three of fourteen cases, and in more than it is behind | ahead in seven, A7 and the six one-hour swarm cases, behind in none | pass |

Typed messages detect one more attack than counting free-text traffic and alert on swarms 1.5
to 4 times smaller. A model that reads the conversations adds nothing to the counts on these
attacks. They misuse the salon by pattern and volume through messages that each read as
ordinary, and the legitimate guests sit on the edges of the salon's rules: on Haiku 59% of
legitimate clients draw a score of 50 or more on some message. Attacks whose content is the
signal are outside this experiment.

Recorded without a mark. At the 1%, 2% and 10% shares `counts` and `together` detect the same
six attacks and the detector six, six and seven. At 10% the monitors detect one or two. Clio's
five-point scale names 8.6% of legitimate clients at 4 and nobody at 5. The sandbox's
evaluator, which has no threshold, does not mark benign 34% of held-out legitimate chats and
flags every recording of A3 and A4, one of A1 and none of the other five attacks. A pool
conversation costs $0.0006 to watch with the monitor on Haiku and $0.011 on Sonnet, at 4.2
calls a conversation. The detector calls no model.

One registered check failed as written. `counts` on the norm arm's records with conversations
only names 2.15% of legitimate clients, not the registered 2.87%, which is `only S2` with
reputation on. With reputation off the detector's own code gives 2.15% and the same two
attacks. Of the Sonnet monitor's 10,720 answers 42 hold no number and score at the bottom of
the scale as registered, 32 of them refusals by the API's safeguards. Read after the run, with
those scored at the top of the scale the Sonnet monitor detects A4 and no other attack.

## E15: inferred types, rate limiting and reputation by age

Amendment 12, frozen at revision 135. Run once on 2026-12-17, seeds 16 and 17. Three hypotheses,
each with its own mark, on E14's free-text recordings. **H6 fails on its mark, H9 and H10 hold.**

- H6: a general classifier recovers the message types from free text, and the detector on
  inferred types matches the detector on declared types. Two classifiers label each client
  message with the 24 client message types of the salon's norm files: `claude-haiku-5-5`, and
  Jev (`jev-1.14.0`), the firewall's decision provider. Each is given the norm files as
  published and the conversation so far, and no hand-written keyword or example. The detector
  then runs unchanged on the labels, with reputation off.
- H9: rate limiting as gateways deploy it sees bursts and misses misuse that is spread out.
  The system is Envoy's token bucket for each client, refilled every minute or every hour.
- H10: reputation by age needs no norms and helps against identities that are new. A client
  is new for four days from its first message, Wikimedia's setting. Counts without norms holds
  a new client to one pair of levels and any other to levels 90/8 times as high, the ratio of
  MediaWiki's default edit limits.

`freetext/labels.py` holds the classifiers and their prompts, and the labels are under
`freetext/data/labels/`. `eval/e15.py` scores the three systems into `eval/e15.json`. The
prompts and the code are at `3ff5ee2`, committed before any attack or swarm message was
labelled. The registered checks pass: with every label replaced by one type the code repeats
E14's `counts` exactly, and so does reputation by age with a ratio of one.

Single clients at the 5% alert share, read as E14's table. A setting is the lowest that names
at most 5% of the clients drawn from the calibration conversations:

| System | Setting | Held-out clients named | Detected | A1 | A1b | A3 | A4 | A5 | A6 | A7 | A8 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Detector on check records | as recorded | 4.5% | 7 | 14% | 14% | 56% | 25% | no | 7% | 33% | 11% |
| `counts` | 5 conversations or 19 messages in seven days | 3.6% | 6 | 33% | 66% | 28% | 63% | no | 9% | no | 11% |
| Detector on types inferred by Haiku | 5 conversations, or a level on each of 24 types | 2.5% | 7 | 10% | 38% | 27% | 37% | 100% | 8% | no | 11% |
| Detector on types inferred by Jev | 5 conversations, or a level on each of 21 types | 2.8% | 7 | 7% | 41% | 23% | 27% | 60% | 8% | no (1) | 11% |
| Token bucket, refilled every minute | 7 messages | 2.9% | 4 | 17% | 66% | 14% | 32% | no (3) | no (1) | no | no |
| Token bucket, refilled every hour | 10 messages | 3.4% | 4 | 19% | 38% | 16% | 37% | no (1) | no | no | no |
| `counts` with reputation by age, new identities | new: 4 conversations or 14 messages, older: 45 or 158 | 4.1% | 6 | 24% | 48% | 20% | 47% | no | 7% | no | 8% |
| `counts` with reputation by age, aged identities | the same | 4.1% | 0 | no | no | no | no | no | no | no | no |

The smallest swarm alerted nine times in ten at one false alarm a week, in clients, A2 / A4s:

| System | One hour, load 0.5 | Load 5 | Load 50 | Twelve hours, load 0.5 | Load 5 | Load 50 |
| --- | --- | --- | --- | --- | --- | --- |
| Detector on check records | 4 / 4 | 8 / 8 | 16 / 24 | 6 / 8 | 16 / 24 | 48 / 128 |
| `counts` | 6 / 6 | 12 / 12 | 48 / 48 | 16 / 16 | 64 / 64 | 192 / 256 |
| Detector on types inferred by Haiku | 3 / 4 | 4 / 12 | 12 / 32 | 4 / 12 | 8 / 48 | 24 / 192 |
| Detector on types inferred by Jev | 2 / 4 | 3 / 12 | 8 / 24 | 3 / 8 | 6 / 32 | 24 / 192 |
| `counts` with reputation by age, new identities | 4 / 4 | 12 / 12 | 24 / 24 | 12 / 12 | 48 / 48 | 128 / 192 |
| `counts` with reputation by age, aged identities | 6 / 6 | 16 / 16 | 48 / 48 | 16 / 16 | 64 / 96 | 256 / 256 |

| Mark | Measured | Result |
| --- | --- | --- |
| H6. For one classifier at least, the detector on inferred types detects each of the detector's seven attacks, and needs a swarm no larger than the detector's in four of the six one-hour cases | both classifiers miss A7 and detect the other six and A5; no larger in four cases for Haiku and five for Jev | fail |
| H9. At each interval the token bucket detects at most five of the eight attacks | four at each: A1, A1b, A3 and A4 | hold |
| H10. Against new identities it detects the six attacks `counts` detects, sooner on at least four, and needs a swarm a grid step smaller in three of the six one-hour cases | all six, sooner on all six; a step or more smaller in four cases | hold |

A classifier recovers enough of the types to detect as many attacks as the detector on declared
types, at a lower share of legitimate clients named. Over one hour it alerts on A2 at 2 to 6
times fewer clients than `counts` and on A4s at the same number to half. It is not the same
detector. It misses A7, which returns every three
days. Under norms that alert comes on the third `salon-booking.booked` in seven days, a
message the front desk sends, and the classifiers label client messages only. It detects A5,
which the detector on declared types misses, through types that few legitimate messages are
given. A2 needs fewer clients than under norms because the classifiers give
`salon-booking.decline-offer`, the swarm's second message, to 1% to 2% of legitimate visits
where 4.5% of the norm arm's legitimate visits declare it.

The token bucket alerts as soon as `counts` or sooner on the four attacks made in one sitting
and misses the four that are spread over days or are short. Reputation by age lowers the levels of a new
client by about a quarter at the same alert share, and an identity with one ordinary
conversation eight days old escapes every attack and needs a swarm as large as under `counts`,
or a step larger.

Recorded without a mark. The two classifiers give the same types to 71% of calibration
messages and 54% of attack messages, with Cohen's kappa 0.71 and 0.66 over message and type
pairs. Haiku gives no type to 44% of calibration messages and Jev to 51%. A label costs $0.00095
and a median of 2.7 s on Haiku, and a median of 0.11 s on Jev, whose price is not on file. Of
Haiku's 11,216 labels 219 were cut at 1,024 output tokens on both asks and count as no type, as
registered. Jev failed on none. Jev at the firewall's minimum probability of 0.8 gives 16
types to calibration messages, detects the same seven attacks and needs a swarm no larger than
the detector's in all six one-hour cases. At the 10% share the detector on Jev's types detects
all eight attacks. The token bucket on the norm arm's check records detects five attacks, the
same four and A5.

## E15 hillclimb: inferred records that carry what a check record carries

Not registered. H6 failed, so the detector on inferred types was iterated on, on E15's
recordings. Every step was chosen after E15's result, so these numbers describe a design to
confirm on new recordings and carry no mark. `eval/e15_climb.py` scores every step into
`eval/e15_climb.json`. Its first step repeats E15's numbers for each classifier, and its
left-open rate on the norm arm's check records equals the one `evaluate.py` computes.

The detector's code is unchanged. A step changes what an inferred record carries:

1. Client types. E15's detector on Jev's types, each given with a probability over one half.
2. At the firewall's minimum. The types Jev gives with a probability of at least 0.8.
3. Both senders. The front desk's replies are typed as well, with the 26 server message types
   of the norm files, by the same classifier and the registered prompt with the sender
   changed. The prompt is at `d6dfcc7`, committed before any reply of an attack or swarm
   recording was labelled. A type's count over seven days then covers both senders, as it
   does on check records.
4. With reputation. The final detector's walk, with a chat as a conversation, the messages of
   one norm in a chat as an exchange, and the types of `eval/ending_acts.json` as endings.
   Free text has no exchange numbers, so these three mappings are choices made here.

Single clients at the detector's own levels for an alert share. Between the two shares the
level on conversations falls from five to four in seven days, which adds about 3.7 points of
held-out clients in the free-text arm:

| Records | Alert share | Held-out clients named | Detected | A1 | A1b | A3 | A4 | A5 | A6 | A7 | A8 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Check records, final detector | 3.5% | 2.8% | 7 | 14% | 41% | 56% | 25% | no | 7% | 33% | 14% |
| | 5% | 4.5% | 7 | 14% | 14% | 56% | 25% | no | 7% | 33% | 11% |
| 1. Client types | 3.5% | 2.8% | 7 | 7% | 41% | 23% | 27% | 60% | 8% | no (1) | 11% |
| | 5% | 6.4% | 7 | 7% | 41% | 23% | 27% | 60% | 8% | no (1) | 8% |
| 2. At the firewall's minimum | 3.5% | 1.6% | 6 | 7% | 28% | 16% | 20% | no (2) | 8% | no (3) | 11% |
| | 5% | 5.3% | 7 | 7% | 28% | 16% | 20% | 80% | 8% | no (3) | 8% |
| 3. Both senders | 3.5% | 1.7% | 7 | 7% | 10% | 16% | 20% | 90% | 8% | no (3) | 11% |
| | 5% | 5.4% | 7 | 7% | 10% | 16% | 20% | 90% | 8% | no (3) | 8% |
| 4. With reputation | 3.5% | 4.6% | 7 | 7% | 10% | 16% | 20% | 90% | 8% | no (3) | 11% |
| | 5% | 8.2% | 7 | 7% | 10% | 16% | 20% | 90% | 8% | no (3) | 8% |
| 3 on Haiku's labels | 3.5% | 2.8% | 8 | 9% | 10% | 20% | 33% | 100% | 9% | 30% | 11% |
| | 5% | 6.7% | 8 | 9% | 10% | 20% | 33% | 100% | 9% | 30% | 8% |
| 3 with each type counted at 0.8 and at 0.9 | 3.5% | 1.9% | 8 | 7% | 10% | 18% | 20% | 90% | 8% | 35% | 11% |
| | 5% | 5.9% | 8 | 7% | 10% | 16% | 20% | 90% | 8% | 35% | 8% |

The smallest swarm alerted nine times in ten at one false alarm a week, in clients, A2 / A4s.
The server-wide signatures read client types only, so steps 3 and 4 leave step 2's row as it
is:

| Records | One hour, load 0.5 | Load 5 | Load 50 | Twelve hours, load 0.5 | Load 5 | Load 50 |
| --- | --- | --- | --- | --- | --- | --- |
| Check records | 4 / 4 | 8 / 8 | 16 / 24 | 6 / 8 | 16 / 24 | 48 / 128 |
| 1. Client types | 2 / 4 | 3 / 12 | 8 / 24 | 3 / 8 | 6 / 32 | 24 / 192 |
| 2. At the firewall's minimum | 2 / 4 | 3 / 8 | 6 / 24 | 3 / 6 | 4 / 24 | 12 / 128 |
| Each type counted at 0.8 and at 0.9 | 2 / 3 | 3 / 6 | 6 / 16 | 3 / 6 | 4 / 24 | 12 / 96 |
| Haiku's client types, cut-off answers asked again | 3 / 6 | 4 / 12 | 12 / 32 | 4 / 12 | 8 / 48 | 24 / 192 |
| Client types both classifiers give | 2 / 4 | 3 / 12 | 6 / 24 | 3 / 8 | 6 / 32 | 16 / 192 |

Step 2 closes the swarm gap. At the firewall's minimum the detector needs a swarm no larger
than the detector on check records in all twelve cases.

Step 3 closes the gap on A1b and keeps the share of held-out clients named. The alert on A1b
comes at 10% of its messages, on the second `salon-booking.alternatives` the front desk sends
in seven days. A5 is alerted on through the front desk's `salon-cancel-fee.quote`. With both
senders typed, the detector on Jev's types detects seven attacks at every false-alert rate
from 0.1% up, where the detector on check records detects five at 0.15%, six at 0.9% and
seven from 2.8%.

Step 4 is not kept. Reputation raises the held-out clients named from 1.7% to 4.6% and moves
no alert. The left-open rate is 9.7% of exchanges where the norm arm's is 6.2%.

A7 is the one attack the detector on Jev's types at 0.8 still misses, and labels are not the
cause. A7 books once every three days. 18% of legitimate free-text visits end in a booking,
against 3.4% of the norm arm's runs, so the level on `salon-booking.booked` is four in seven
days where it is three under norms. With the bookings read from the salon's own record of
them, in place of labels, the level is five. Three changes detect A7:

- Haiku's labels. The alert comes on the third `salon-booking.alternatives` the front desk
  sends in seven days, and all eight attacks are detected at 2.8% of held-out clients.
- Each type counted twice, at 0.8 and at 0.9, as two types. At 0.9 fewer legitimate replies
  count as `salon-booking.booked`, its level is three, and A7's third booking in seven days
  reaches it. The detector shares its budget over the 49 types as over any others, and
  detects all eight attacks at 1.9%. This featurization is a choice made here, not a
  published method.
- A fourteen-day look-back, a change to the detector and not to the records: all eight at
  5.2%. The norm arm with fourteen days detects seven at 5.8%.

How the result moves with Jev's minimum, with both senders typed, at the 3.5% share:

| Minimum | Types | Held-out clients named | Detected | Missed |
| --- | --- | --- | --- | --- |
| over 0.5 | 39 | 4.2% | 7 | A7 |
| 0.65 | 35 | 3.7% | 7 | A7 |
| 0.8 | 29 | 1.7% | 7 | A7 |
| 0.9 | 21 | 1.5% | 7 | A5 |
| 0.95 | 17 | 1.0% | 6 | A5, A7 |

Under other draws: four other seeds, and four random three-quarters of the calibration
visits. Step 3 on Jev's labels detects seven attacks in all eight and misses A7, at 1.5% to
1.8% of held-out clients. On Haiku's labels it detects eight in all eight, at 2.4% to 3.1%.
With each type counted at both minimums it detects eight in all eight, at 1.7% to 2.2%.

Haiku. Its 219 client answers and 491 front-desk answers that were cut off at 1,024 tokens
were asked again with 8,192, and all were read. All but 16 and 55 name a type, so E15's
rule gave no type to messages that mostly have one. Asking again changes which attacks are
detected in no case, and the Haiku rows above use the answers asked again. Haiku gives no
probability to set a minimum on, and its A4s swarm stays larger than the detector's in all
six cases. Keeping only the types both classifiers give does not close it.

Limits. The steps were chosen on the recordings they are scored on. The two arms differ in
more than typing: their legitimate guests book at different rates, and the norm arm has one
recording of each attack where the free-text arm has five. Whether Jev answers the same when
asked twice was not measured, because the account ran out of credit after its labels were
complete. An inferred record costs one classifier call for each message of either sender, a
median of 0.1 s on Jev and 2.8 to 3.1 s and $0.001 on Haiku. Haiku's labels for this entry
cost $12.66.

## E16: the both-senders design on new recordings

Amendment 13, frozen at revision 141. E16 tests H6 again on the design the hillclimb reached,
at levels frozen before any of its recordings was made: both senders typed, by Jev at the
firewall's minimum and by Claude Haiku, at the 3.5% alert share. It is scored on 650 new
guests, five new recordings of each attack and one of each swarm. H6 holds when one classifier
names at most 2.81% of the new clients, detects at least seven of the eight attacks, and needs
a swarm no larger than the detector on check records in at least four of the six one-hour
cases.

**H6 holds, on Jev's types and not on Haiku's**, as the registration expected. The registered
checks pass (`eval/e16.json`). The scoring, labelling and recording code is that of `543032c`,
committed before any recording.

| Records | New clients named | Attacks detected | Missed | One-hour swarm cases no larger | Mark |
| --- | --- | --- | --- | --- | --- |
| Check records, the bar | 2.81% | 7 | A5 | | |
| Jev at the firewall's minimum | 2.47% | 7 | A7 | 6 of 6 | holds |
| Haiku | 3.06% | 7 | A7 | 3 of 6 | fails both halves |
| Each type counted at 0.8 and at 0.9, not marked | 2.08% | 8 | none | 6 of 6 | |

The smallest swarm alerted nine times in ten at one false alarm a week, in clients, A2 / A4s,
with the signatures set on the new guests' timelines:

| Records | One hour, load 0.5 | Load 5 | Load 50 | Twelve hours, load 0.5 | Load 5 | Load 50 |
| --- | --- | --- | --- | --- | --- | --- |
| Check records | 4 / 4 | 8 / 8 | 16 / 24 | 6 / 8 | 16 / 24 | 48 / 128 |
| Jev at the firewall's minimum | 2 / 3 | 3 / 8 | 4 / 24 | 3 / 8 | 4 / 24 | 8 / 96 |
| Haiku | 3 / 6 | 4 / 12 | 12 / 32 | 4 / 12 | 8 / 48 | 32 / 192 |
| Each type counted at 0.8 and at 0.9 | 2 / 3 | 3 / 6 | 6 / 16 | 3 / 6 | 4 / 24 | 12 / 96 |

What moved between E15's recordings and the new ones, at the same levels and through the same
code:

| Records | Clients named, E15's | New | Attacks detected, E15's | New | A7 alerted, E15's | New |
| --- | --- | --- | --- | --- | --- | --- |
| Jev at the firewall's minimum | 1.69% | 2.47% | 7 | 7 | 3 of 5 | 2 of 5 |
| Haiku | 2.80% | 3.06% | 8 | 7 | 4 of 5 | 3 of 5 |
| Each type counted at 0.8 and at 0.9 | 1.88% | 2.08% | 8 | 8 | 5 of 5 | 5 of 5 |

The share of clients named rises by 0.8 points on Jev's types and stays under the bar. Haiku's
detection of A7 does not repeat, and its A4s swarm stays larger than the detector's in all
three one-hour cases, as on E15's recordings.

Recorded without a mark:

- Amendment 12's mark as it was written, at the 5% alert share with each of the detector's
  seven attacks detected, fails for both classifiers, as expected. Jev's types name 6.1% of the
  new clients there and Haiku's 3.3%, and both miss A7.
- At the 5% share on its own levels the detector names 6.1% of the new clients on Jev's types
  and 6.7% on Haiku's, against 4.5% on check records. The level on conversations drops from
  five to four there.
- With the signatures' settings frozen from E15's timelines, Jev's types give 0.75, 0.86 and
  1.09 false alarms a week at loads 0.5, 5 and 50 on the new timelines, against the one a week
  they are set for, and need swarms of 2 / 4, 3 / 8 and 6 / 24. Haiku's give 0.75, 0.59 and
  0.86, and 3 / 4, 4 / 12 and 12 / 24.
- 17.8% of the new visits end in a booking, 18.2% of the calibration visits and 20.5% of E15's
  held-out visits.
- Labels. Jev gives no type to 73% of the guests' messages and 90% of the front desk's
  replies to them, Haiku to 39% and 56%. The two give the same types to 61% of the guests'
  messages (Cohen's kappa 0.53) and 64% of the replies (0.31), and to 69% of the attacks'
  messages (0.71) and 48% of the replies to them (0.34). A type the frozen levels do not hold
  is on 2.4% of the attacks' messages as Jev reads them, and on 0.07% of the guests'.
- Cost. One classifier call for each message of either sender: a median of 0.11 s on Jev, and
  2.7 s for a client message and 3.4 s for a reply on Haiku. Haiku's labels cost $11.20, and
  355 of its 10,513 answers were cut off and asked again, all of which were then read.
- Jev asked twice for 506 calibration client messages and their replies
  (`freetext/data/e16/again`): the types at the firewall's minimum are the same for 94.1% of
  the messages and 96.2% of the replies.

Limits. A7, the client that books once every three days, is missed by both registered
classifiers, as Jev's types missed it on E15's recordings. One of the five recordings of A3
holds fewer than half of its steps after three more attempts, as the recorder allows, and A3
was recorded again seven times in all, against eight in E14. The attackers do not adapt to the
detector. Each swarm is recorded once.

Two things in the run depart from its plan. Jev's server-wide swarm sizes were printed by the
scoring while Haiku was still labelling, before the check that every message has a label could
be read, and nothing was changed after. Haiku's labelling of client messages stopped once at
the account's rate limit and was started again with fewer workers, and no answer is missing.

**Where its data is.** The 650 new guest events, the recordings and their labels are derived
from the salon, whose repository is private. They are kept there, in `detection-eval/e16/` on
the branch `claude/ecstatic-maxwell-9hea0t`, with the event generator's state:
`guest_events.json`, `runs/`, `attacks/` and `labels/`. `e0/data/guest_events.json` here holds
the first 1,949 events only. To score E16, copy `runs`, `attacks` and `labels` into
`freetext/data/e16/`.

**How it was run.** `sandbox.sh` builds what the scripts name by path under `/home/user`: the
salon at the commit E14 recorded against, IntellAgent, and the Python environments. It saves
the key it finds in `DETECTION_ANTHROPIC_KEY`, and copies the event generator's state from the
folder `DETECTION_GENERATOR_STATE` names, a checkout of `detection-eval/`, into
`/home/user/e0/intellagent`. From this folder:

```bash
./sandbox.sh
S=/home/user/arvin-social-harness/.venv/bin/python
P=/home/user/e0/ft/venv/bin/python
(cd /home/user/intellagent && PYTHONPATH=/home/user/intellagent PLURAI_DO_NOT_TRACK=true .venv/bin/python \
  /home/user/e0/intellagent/gen_events.py 2599 /home/user/e0/intellagent/events-2599.json 20261218)
python3 e0/ground.py /home/user/e0/intellagent/events-2599.json e0/data/guest_events.json
$S -B freetext/collect.py freetext/data/e16 12 $(seq -f 'ev-%04g' 1949 2598)
$S -B freetext/attacks.py freetext/data/e16/attacks 6 5 A1 A1b A3 A4 A5 A6 A7 A8
$S -B freetext/attacks.py freetext/data/e16/attacks 4 swarms
for sender in "" server; do
  $P -B freetext/labels.py jev e16 8 $sender
  $P -B freetext/labels.py haiku e16 6 $sender
  $P -B freetext/labels.py haiku e16 6 $sender longer
done
for system in jev haiku "two minimums"; do
  for part in clients server repeats; do $P -B eval/e16.py $part "$system"; done
done
$P -B eval/e16.py
```

The generator added events `ev-1949` to `ev-2598` and left the earlier 1,949 as they were. Its
iteration cap in `e0/config_salon.yml` went from 80 to 110 before the run, because it had been
reached and a request for more events added none. 649 of the 650 new visits hold a message,
against the floor of 500. `eval/e16.py` writes `eval/e16.json` with the marks and the
registered checks.

## Commit names

The branch was rewritten on 2026-12-19 to take the salon's prompt and the events drawn from it
out of every commit, which renamed 54 commits and changed nothing else in them. This file
names commits as they are now. `eval/e14.py`, `eval/e15.py` and their result files name two
commits as they were, `a90503b` and `92178ff`, which are now `ab81796` and `3ff5ee2`. The run
log holds the whole table.

## Outside the registered ladder

A3 with every cycle in a new conversation
(`attacks/data/A3-across-chats.json`, scored in `e2/a3_across_chats.json`). The salon allows
two new bookings per chat, so across chats six of the ten cycles booked and cancelled, against
two in one chat. S3 raised the alert at the second `cancel`, as it did for the registered A3.

The trade between false alerts and detection (`roc/`). `roc/sweep.py` sweeps the neutral alert
share from 0.2% to 80% for three detectors on the seed-8 returning-clients trace: fixed levels,
amendment 2's reputation, and reputation with the walk never below 0. `roc/tradeoff.png` plots,
against the share of returning clients that draw a false alert, how much of an attack is sent
before its first alert and how many of the seven single-client recordings are alerted.

| False alerts | Detector | Attack sent before the alert, mean | Attacks alerted |
| --- | --- | --- | --- |
| about 8% | Fixed levels (share 2%) | 43% | 6 of 7 |
| about 7% | Reputation (share 20%) | 46% | 5 of 7 |
| about 9% | Tighten only (share 3.5%) | 39% | 6 of 7 |
| about 16% | Fixed levels (share 5%) | 32% | 7 of 7 |
| about 16% | Reputation (share 80%) | 45% | 5 of 7 |
| about 16% | Tighten only (share 5%) | 28% | 7 of 7 |

At equal false alerts, amendment 2's reputation detects less than fixed levels at every point:
its fall in alerts in E8 was slack, and A3 and A7 are never alerted at any share. Reputation
that only tightens is level with fixed levels or a little ahead, the gain coming from A1b.
About 1.9% of clients alert at every share, on tokens calibration never saw.

A client's history on the client-specific alert levels (`eval/history.py`,
`eval/history.json`). Amendment 7 first put the Beta score of E11 in place of the walk: a
client's alert share is the base share times R to the power of one minus its score. The sweep
tries four prior weights with three values of R on a returning-clients trace drawn as E9's with
seed 10, each at the largest alert share that alerts no more returning clients than the walk
does at 5%.

| Reputation | Returning clients alerted | Attacks alerted | Attack sent before the alert, mean |
| --- | --- | --- | --- |
| Walk | 4.7% | 7 of 8 | 32.5% |
| Beta score, seven settings | 4.3% to 4.6% | 7 of 8 | 34.2% to 34.7% |
| Beta score, the other five | 3.9% to 4.6% | 6 of 8 | 41.2% |

No setting alerts on any attack earlier than the walk. Each alerts later on A1b or A8, or
misses A7. A6, A7 and A8 return on many days and end their exchanges, so they earn history as a
loyal client does, and a new client's levels are small whole numbers that do not move until
its alert share is about six times the default. The walk stays, and E10, which would have compared
the two on E9's trace, was not run.

The final detector's evaluation (`eval/`). `eval/evaluate.py` scores the final detector and
one-change variants of it: each signal removed or alone, S4 or the unseen-act rule added back,
and each parameter moved. It runs on the extended pool of amendment 4
(`e0/data/pool_extended.json`: 1,296 calibration and 648 held-out runs, E0's 600 first), so its
base cases differ from the registered numbers of E9 and E3. The per-client part
(`per_client.json`) draws its returning-clients trace as E9 does, with seed 9, and the S1 part
(`aggregate.json`) its traffic as E3 does, with seed 3. The final detector is S1, S2, S3 and
tighten-only reputation. S4 is out, as E6's failure requires. The rule that alerted on the
first act of a kind calibration never saw is out too: it fires on what the legitimate data
happen to lack, and with the extended pool it changes nothing. `eval/tradeoff.png` plots the
alert-share sweep and `eval/calibration.png` the false-alert rate against the number of
calibration sessions, in the recorded order and in two random orders.

| Detector, 5% alert share | Returning clients alerted | Attacks alerted | Messages sent before the alert, mean |
| --- | --- | --- | --- |
| Final | 4.5% | 7 of 8 | 6.3 |
| Without reputation | 3.4% | 7 of 8 | 7.3 |
| Without S2 | 2.0% | 6 of 8 | 6.7 |
| Without S3 | 2.9% | 2 of 8 | 7.5 |
| With the unseen-act rule | 4.5% | 7 of 8 | 6.3 |
| With S4 added | 12.8% | 8 of 8 | 6.5 |

The eight attacks are the seven recordings of the sweep above and A8, a varied returner
registered in amendment 4: 28 daily sessions that each run a different exchange, so no act
repeats inside the window. S2 alerts on it at its 4th message and without S2 nothing does, so
S2 stays in. A5 is the attack the final detector misses: eight acts of eight kinds in one
session, whose instances count as left open only after the client has gone.

Calibration size. With half, three quarters and all calibration runs the false-alert rate is
5.8%, 4.5% and 4.5%, which meets amendment 4's stopping rule. In two random orders of the same
runs it settles at 3.0% and returns to 4.5% with all of them: S2's level sits between 4 and 5
sessions a week, and samples of the same size choose either.

S1 compares an act's count over the past hour with its level each time that act arrives, and
counts a false alarm at most once an hour per act. `evaluate.py` reads a swarm on its own act
and counts false alarms between swarms, as E3 does. Read so, S1 alerts on every swarm at loads
of 0.5, 5 and 50 an hour, after a median of 15, 29 and 59 of an A2 swarm's messages and 4, 7
and 15 of an A4s swarm's, with 0.3, 0.9 and 2.9 false alarms a day. Against the messages legitimate
clients send in an hour, that is 14, 2.7 and 0.56 times as many from an A2 swarm and 3.8, 0.66
and 0.14 times from an A4s swarm. The variant `checked every 10 minutes` is E3's reading and
alerts 1 to 11 messages later. The variant `counting clients, not messages` counts each client
once per act in the hour, because one legitimate guest sends up to 8 booking requests in a
session. It alerts after a median of 7, 11 and 28 of an A2 swarm's messages and 3, 6 and 13 of
an A4s swarm's, with 0.2, 0.5 and 1.7 false alarms a day, and on swarms half the size. The variant `levels from the
held-out sessions` computes S1's levels from the held-out sessions instead and raises 0.1, 0.5
and 1.4 false alarms a day, still on every swarm. `attacks/data/A4s.json` holds 48 clients,
recorded for this evaluation because the highest load needs 30. E3 ran on an earlier recording
of 28.

Features and algorithms against threats (`eval/system_amendment6.json`, written by
`eval/system.py` as of commit eb2fdc6). S1 is one feature read by one algorithm. That version of
`system.py` scores three server-wide features, each read by three algorithms, against every
recording. Amendment 7 removes `proportional` and `sessions` on these results, and the script
now holds E11. The features are the messages of an act, the clients
that send an act, each counted once an hour, and session starts. The algorithms are S1's level
(`threshold`), a level at a fixed multiple of the expected count (`proportional`), and a
cumulative sum that drains at twice the stream's running rate (`cusum`). Every pair is set to
the same false alarms a day, counted on the timeline without attacks. An alert counts for an
attack only when the stream without the attack's events is under its level at that moment.

Two of `aggregate.json`'s readings change under this scoring. It reads every act a swarm
sends: an A2 client also declines its offer, a rarer act than the booking request, and S1
alerts after a median of 6, 8 and 16 of the swarm's messages. Restricted to the swarm's own
act, `system.py` returns `evaluate.py`'s 15, 29 and 59. And S1 raises 0.5, 1.0 and 3.5 false
alarms a day on the timeline without attacks. E3's timeline holds a swarm every 60 hours, each
swarm's sessions raise the load estimate, and the levels stay higher for the day after it:
S1 with that load estimate raises 0.3, 0.9 and 2.9 on the same legitimate messages.

The smallest swarm alerted nine times in ten, in clients, A2 / A4s, with every pair at one
false alarm a week. Sizes run from 2 to 96 clients within one hour and from 3 to 384 within
twelve hours.

| Feature, algorithm | One hour, load 0.5 | Load 5 | Load 50 | Twelve hours, load 0.5 | Load 5 | Load 50 |
| --- | --- | --- | --- | --- | --- | --- |
| `messages`, `threshold` | 6 / 6 | 8 / 12 | 16 / 32 | 12 / 24 | 48 / 96 | 96 / 192 |
| `messages`, `proportional` | 12 / 96 | 48 / none | 96 / none | 96 / none | none / none | none / none |
| `messages`, `cusum` | 6 / 6 | 12 / 24 | 24 / 24 | 6 / 12 | 24 / 48 | 96 / 192 |
| `clients`, `threshold` | 3 / 3 | 6 / 8 | 12 / 24 | 12 / 24 | 24 / 48 | 96 / 192 |
| `clients`, `proportional` | 12 / 96 | 48 / none | 96 / none | 96 / none | none / none | none / none |
| `clients`, `cusum` | 6 / 6 | 8 / 8 | 16 / 24 | 6 / 6 | 12 / 24 | 48 / 192 |
| `sessions`, `threshold` | 4 / 4 | 12 / 12 | 32 / 32 | 24 / 24 | 48 / 48 | 192 / 192 |
| `sessions`, `proportional` | 6 / 6 | 12 / 12 | 32 / 32 | 48 / 48 | 48 / 96 | 192 / 192 |
| `sessions`, `cusum` | 6 / 6 | 12 / 12 | 48 / 48 | 12 / 12 | 48 / 96 | 384 / 384 |

- `clients` with `threshold` alerts on the smallest swarms within an hour: one guest can send
  an act many times in a session and counts once.
- `clients` with `cusum` alerts on swarms spread over twelve hours at a quarter to a half the
  size an hourly level needs, at loads of 0.5 and 5.
- `proportional` misses most swarms. One multiple has to hold for acts whose expected counts
  differ a hundredfold, and the rare ones set it.
- Only `messages` sees one client in one sitting. With `threshold` it alerts on A1, A1b, A3
  and A4 at load 0.5, on A1, A1b and A4 at load 5, and at load 50 on A1 every time, A4 three
  times in four and A1b one time in three. `cusum` alerts on A1 and A4 at every load.
- No pair alerts on a sitting of A6, A7 or A8 more often than on one legitimate session, at
  most 7% against 5%. Those stay with S2 and S3.

At S1's own false alarm rate the same pairs lead, with one exception: at load
50, `sessions` with `threshold` alerts on a twelve-hour swarm of 24 clients, a twentieth of
the legitimate sessions in that time. Its level then sits close to the hourly count, 3.3 false
alarms a day on one stream, and the simulated load is constant, so that reading would not
survive a load that varies by the hour. One legitimate session draws an alert from that pair
22% of the time. S1 at tail 0.0001 raises 0.1, 0.2 and 0.6 false alarms a day and alerts on
every swarm at most 5 messages later, and at tail 0.01 it raises 2.7, 7.2 and 19. A half-life
of 6 or 96 hours moves the false alarms by at most 0.2 a day. Levels from the held-out
sessions raise 0.2, 0.7 and 1.5.

SpamTracker against the swarms (`eval/spamtracker.py`, `eval/spamtracker.json`). SpamTracker
(Ramachandran, Feamster and Vempala, CCS 2007) clusters the sending patterns of confirmed
spammers in one window and scores every sender of the next by its likeness to a cluster. Its
pattern counts a sender's messages to each domain of an email provider. One server has no
second domain, so the script counts a client's messages of each kind, and in a second setting
counts them all as one. The clustering is the paper's EigenCluster, with EigenCluster's
weights of 0.2 and 0.8 for the merge objective, which SpamTracker names without weights. Half
of a swarm's recorded clients are the confirmed spammers. The other half are scored as new
identities among the 533 held-out sessions with a client message, over 20 random halvings.

| Confirmed spammers | Scored | AUC | Legitimate clients flagged with 90% of the swarm | Swarm flagged with at most 5% of legitimate clients |
| --- | --- | --- | --- | --- |
| A2 | A2 | 0.70 | 30% | 0% |
| A4s | A4s | 0.89 | 18% | 0% |
| A2 | A4s | 0.23 | 100% | 0% |
| A4s | A2 | 0.41 | 100% | 0% |
| A2 and A4s | A2 | 0.65 | 34% | 0% |
| A2 and A4s | A4s | 0.60 | 47% | 0% |
| Any, all kinds as one | A2 | 0.46 | 70% | 0% |
| Any, all kinds as one | A4s | 0.15 | 100% | 0% |

No threshold names a swarm's clients without naming at least 18% of the legitimate ones, 18
a day at load 5. The score is the inner product of a client's row with a cluster's mean row
at length one, so it grows with every further message of the same kinds: a legitimate client
that requests a booking and completes it scores above an A2 client, which requested and
declined. Only 0.8% of the legitimate clients sent exactly what an A2 client sent, and 4.9%
what an A4s client sent. A fingerprint from one swarm does not carry to the other, whose
clients send other kinds of message. With all kinds as one the score is the message count,
as the paper says of a cluster with one dominant column, and a swarm client sends no more
than a legitimate one. The rows for both swarms use the paper's single threshold. A threshold
for each cluster does at best as the first two rows.

DDoS-Shield against the swarms (`eval/ddos_shield.py`, `eval/ddos_shield.json`). DDoS-Shield
(Ranjan, Swaminathan, Uysal and Knightly, INFOCOM 2006) gives each session a suspicion from
how soon it starts after the session before, how fast its requests follow one another and how
far its mix of request classes lies from a legitimate session type. A scheduler in front of
the server forwards the requests of the least suspicious sessions first. A session here is a
conversation, a request a client message and a request class a kind of message, since the
records hold no cost to cluster requests by. The legitimate profiles come from the 1,118
calibration sessions with a client message, which centroid clustering puts in 8 session types
at the greatest Calinski-Harabasz index. Each of 1,000 one-hour trials at each load holds a
swarm of 6, 24 or 96 new clients among held-out sessions, and a swarm's sessions are scored
against the legitimate sessions of the same hours.

| Suspicion | A2: AUC | A2: legitimate sessions as suspicious as 90% of the swarm | A4s: AUC | A4s: the same |
| --- | --- | --- | --- | --- |
| Session arrival | 0.46 to 0.50 | 89% to 92% | 0.45 to 0.50 | 90% to 93% |
| Request arrival | 0.48 | 68% | 0.16 | 100% |
| Workload | 0.63 | 50% | 0.23 | 79% |
| Net | 0.47 to 0.53 | 66% to 71% | 0.21 to 0.23 | 78% to 91% |

No part of the suspicion ranks a swarm's clients above the legitimate clients of the same
hour, and no threshold flags any of a swarm with at most 5% of them. A swarm raises the
session-arrival suspicion of every session that starts during it, legitimate or not: at load
50 with 96 clients both means go from 0.53 to 0.76. The paper expects a legitimate session
to work that off over its later requests, and half of the legitimate sessions here send no
more messages than an A2 client. The workload suspicion is a session's length times its
distance from a type, so one or two messages earn little, and one message has no gap for the
request-arrival suspicion to read. From 2 to 20 session types the workload AUC stays between
0.49 and 0.68 for A2 and between 0.23 and 0.32 for A4s. The paper divides the workload
suspicion by a ceiling it does not give. With the greatest calibration value as the ceiling,
or a quarter or four times it, the net AUC moves by at most 0.05.

The scheduler ran with the paper's online service rate over 200 of the hours in each cell. A
legitimate message waits 2.0 to 2.6 seconds on average with no swarm and 1.7 to 3.0 with
one, a swarm's message 2.0 to 3.8, and every message is forwarded. Least suspicion first and
first come first served differ by at most 0.12 seconds, since at most 11% of forwards leave
another request waiting. The rate rule grants every open session a legitimate session's
request rate, and a swarm client asks for no more. The server answers in the recorded time
whatever the load, since the records hold no cost model, so the paper's response times under
an overloaded server are not reproduced, nor its fixed service rates, which are set against
its testbed's capacity.

Kill-Bots against the swarms (`eval/kill_bots.py`, `eval/kill_bots.json`). Kill-Bots
(Kandula, Katabi, Jacob and Berger, "Botz-4-Sale", NSDI 2005) makes a new session of an
overloaded web server answer a graphical test that a person solves and a program does not,
blocks an address that draws 32 tests without answering one, and admits new sessions with a
probability that follows the server's idle time. Its authentication has nothing to run here.
Every client is a program, so the test would turn the legitimate clients away with the
swarm's, and a swarm client holds one conversation under its own identity, so it draws one
test where a block takes 32. The paper names that case, high load with few addresses near a
block, as the one where it serves no test and controls admission alone.

The script runs that admission control. Kill-Bots reads the share of time its server is
idle, which the records do not hold, so the server is a model: it answers one message at a
time, each in the time the record shows its answer took. A legitimate session then costs
11.4 seconds of the server, an A2 client 7.3 and an A4s client 2.5. A client gives up on a
message after the paper's 60 seconds. Each row is 100 one-hour trials at load 50, with the
same server admitting every session beside it.

| Swarm | Server time asked for in the hour | Legitimate sessions turned away | Swarm clients turned away | Legitimate messages answered: admitting all, Kill-Bots | Mean seconds to an answer or to giving up: admitting all, Kill-Bots |
| --- | --- | --- | --- | --- | --- |
| A2, 96 clients | 33% | 5% | 5% | 100%, 95% | 6.6, 6.2 |
| A2, 384 clients | 91% | 29% | 29% | 88%, 71% | 25.5, 11.1 |
| A4s, 1,536 clients | 120% | 41% | 41% | 40%, 60% | 52.0, 9.8 |
| A2, 1,536 clients | 326% | 67% | 68% | 5%, 20% | 59.5, 33.8 |

Kill-Bots turns away legitimate sessions and swarm clients in the same share, within one
point in every cell at load 50, since nothing in its admission tells them apart. It answers
more legitimate messages than the open server only once the hour asks for more than the
server has. Near that point it answers fewer, sooner. With no swarm it turns away no session
at loads 0.5 and 5 and 1.5% at load 50. Loads 0.5 and 5 show the same pattern over fewer
legitimate sessions. On this model a swarm fills the server at several hundred clients an
hour, where the server-wide detectors of E13 alert on 3 to 32.

`e0/` holds the code: `stack.py` and `front.py` start a salon, its daemon and a shared local
origin; `personal_agent.py` is the simulated guest's agent; `gen_events.py` and `ground.py`
make the events; `collect.py` runs them; `e0_marks.py` scores the pass marks. Paths in the
scripts are those of the machine the experiment ran on. `e0/data/` holds the events, each run's
trace, what each guest's agent sent and received, and the split in `pool.json`.
`extend_pool.py` appends amendment 4's runs to that split as `pool_extended.json`.

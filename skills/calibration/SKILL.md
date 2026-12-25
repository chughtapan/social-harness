---
name: calibration
description: Set the thresholds of the monitoring signatures from the legitimate conversations of a server. Use before you turn on monitoring, and again when the norms, the agent or the traffic change.
---

# Calibration

Computes the [signatures](../setup/references/settings.md#monitoring) of a server from the conversations in a server's database. Every conversation in the database counts as legitimate.

## Inputs

- The server's [directory](../setup/references/settings.md#directory) at `SHARNESS_DIRECTORY`, and its database at `SHARNESS_DATABASE_URL`. Use conversations from [shadow mode](../setup/references/shadow.md) that someone has reviewed for attacks, or simulated ones from [trace collection](../trace-collection/SKILL.md) sent through the server.
- How many conversations the server expects clients to start in an hour, on average. Ask the user.
- Optional: the settings under [Choose](#choose).

## Outputs

A new directory with one file for each signature. A name ends with the norm and message type the signature is about:

| Names start with | What sets the thresholds |
| --- | --- |
| `client-conversations`, and `client-messages` for each message type | The lowest value that keeps the flagged fraction of legitimate clients within the alert share. The message types divide the share equally. |
| `server-messages` and `server-clients` for each message type that only clients send | The count that is rare at the current conversation load. |
| `server-messages-sum` and `server-clients-sum` for the same types | The running sum that legitimate traffic rarely reaches. |

The four kinds of server-wide signatures divide the allowed false alarms equally.

## Choose

| Option | Meaning |
| --- | --- |
| `--alert-share` | Default 0.05. The fraction of legitimate clients that an alert may name in 30 days. The conversation signature and the message signatures each take the whole share, so together they can name more. |
| `--return-visits` | Default 2. How many times, on average, a client comes back in 30 days. |
| `--client-window-hours` | Default 168. The hours in which the client signatures count. |
| `--server-window-hours` | Default 1. The hours in which the server-wide signatures count. |
| `--weekly-false-alarms` | Default 1. How many false alarms a week the server-wide signatures may raise together. |
| `--reputation` | Lowers a client's thresholds as it abandons more instances than legitimate clients do. It alerts on abusers sooner and names more legitimate clients. |
| `--settled` | For a database with more than a week of the server's real traffic. Without it, base thresholds hold a new server to the same false alarms in its first week, and hide small swarms spread over many hours. |

## Process

```text
COLLECT   If agents exchange plain text, set SHARNESS_INFER_MESSAGE_TYPES=true and give the
          server a signatures/ directory with no signature in it, so that monitoring stores
          the message types it infers. Typed messages need neither.
          Collect conversations until the common requests appear many times. The types that
          do not appear get no signature.

REVIEW    Show the user what the database holds: how many clients, conversations and messages
          of each type. Ask them to confirm that it has no attack or test traffic.
          Stop if they cannot confirm it.

CALIBRATE From a checkout of Social Harness, build it, then run
            node skills/calibration/calibrate.js --load <conversations an hour> --output <new directory>
          Add the options the user chose. The same input gives the same output.

CHECK     Read the thresholds with the user. A threshold of 1 or 2 on a common request means
          the database has too few conversations.
          Make the files the server's signatures/, keeping any signature the user wrote,
          and restart the server.
          On start, monitoring reads the stored events again and raises no alert for them.

FOLLOW    After a week, count the alerts and review them with the user. Run CALIBRATE again
          with --settled, and whenever the norms, the agent or the traffic change.
```

---
name: trace-collection
description: Collect real conversation and tool traces from an agent using IntellAgent and an independent coverage reviewer. Use existing traces, when available, to seed new tasks and assess coverage.
---

# Trace collection

Give this skill a service agent to test. It runs IntellAgent guests against the agent and saves the generated scenarios and actual conversations in `run.json`.

For a fresh run, launch the orchestrator in a new conversation with only this skill and the startup inputs below. Start its proposer in a new conversation. Start the independent reviewer when the proposer claims exhaustion. Prior run files, feedback and case-specific scripts are inputs only if the user explicitly supplies them.

Act as the orchestrator. Keep the proposer and reviewer in separate conversations. Send each its role section below along with its inputs. The orchestrator alone writes the shared run file.

## Orchestrator

### Inputs

- From the user at startup: which agent to test (a repository link or local folder), how to reach its test environment if the repository does not explain it, and any limits on what the run may do. For example, use the test salon database and send no messages to real customers.
- Read the Git revision from the agent's local source folder. Use the requested output directory or choose one and report it. Sources are the agent's instructions, descriptions of its tools, and any existing user conversations available for testing. Ask for a location only if needed material lives elsewhere.
- Optional input: a file or folder of historical traces in its existing format. Give both roles access to these sources. With no traces, start from the agent's instructions and tools.
- During the run: the proposer returns tasks and execution results; the reviewer returns open questions. On resume, recover both from the saved run.

### Outputs

You own `run.json`. Append rounds in execution order. Each task stores the IntellAgent event actually used, its source references, and its verified execution. Store the event inline before dispatch. Read intent, expected behaviour, delivered turns, tool results and observed outcomes directly from this file. Task batches have null critique and empty gaps. When the proposer claims exhaustion, append an empty round with its explanation in exhaustion. Save the coverage review on that round.

```json
{
  "target": {"repo": "...", "revision": "...", "scope": "..."},
  "rounds": [{
    "tasks": [{
      "id": "r1-1",
      "event": {"id": 1, "scenario": "...", "description": {"event_description": "...", "expected_behaviour": "..."}, "relevant_rows": null, "database": null},
      "sources": ["path and clause or trace turn"],
      "execution": {"status": "completed", "turns": [{"role": "user", "text": "..."}], "observations": ["..."]}
    }],
    "critique": null, "gaps": []
  }],
  "status": "running", "stop_reason": null
}
```

The example shows the core event fields. Preserve all native description fields, fixture rows and any event database needed for execution in lossless JSON form. Use test identities and sanitize sensitive source data before generation. Keep the first delivered guest message in execution.turns. Original session logs can corroborate the record.

A proposed task has null execution. Before dispatch, set execution to {"status":"started","session":"..."} with a stable reference where its target evidence can be recovered. Retain that reference with the result. An unreviewed round has null critique. Final execution status is completed, failed or blocked. A completed dialogue can expose a target failure. Final run status is exhausted or blocked; record the reason and remaining gaps.

### Process

```text
START   Use the requested run directory. If an orchestrator already owns it, report its progress.
        Hold exclusive writer ownership through the host or an OS lock for the duration of the run.
        Create run.json only if absent. Otherwise load it, preserving existing fields and rounds.
        Check the saved target, revision and scope before continuing. Report any mismatch.
        Return an exhausted run as saved. Resume a blocked run only when its blocker has cleared.
        Save each checkpoint by atomically replacing run.json in the same directory.

RESUME  Reconnect to the proposer or start a fresh one with its role prompt,
        target, test environment, source locations and saved history. Reuse existing IntellAgent setup.
        For an interrupted round, recover results for started tasks from their session references.
        If a task is still running, collect its result. If delivery is uncertain, retain any verified
        turns and record the blocker. Dispatch again only with proof the old attempt cannot deliver
        and never did. Leave tasks with final results alone.
        Dispatch pending tasks. If the last round has an exhaustion explanation and null critique, GOTO REVIEW.
        After a reviewed round, use its saved gaps at PROPOSE. A fresh run starts with no gaps.

PROPOSE Save every event returned by IntellAgent in run.json with its dataset and event ID.
        Reconcile the saved IDs with the generated batch before dispatch. On resume, reuse the
        row for the same dataset event. Distinct events with similar wording each get a trial.
        Execute every in-scope event the fixture can support. For any event that cannot run,
        record blocked on that row with the specific scope limit or missing prerequisite.
        For a provider or fixture blocker, try recovery; if it prevents further work, save blocked and the reason.
        For an exhaustion claim, save the explanation in an empty round and GOTO REVIEW.
        Give each saved task a stable ID and leave critique null.
        For each pending task, save its started status and session reference before authorizing
        the proposer to execute that ID. Collect its result and GOTO VERIFY.

VERIFY  Check reported executions against original target-session evidence.
        Preserve delivered user, agent and tool turns in order, with secrets and private identifiers redacted.
        If only a summary exists, retain it in observations and request the original.
        If delivery cannot be substantiated, record blocked with empty turns.
        Preserve verified partial turns when a later call fails. Save the result under its existing ID.
        Continue with the next pending task. When all tasks have results, send the accumulated evidence to the proposer and GOTO PROPOSE.

REVIEW  Give the independent reviewer the exhaustion explanation, sources and verified results across all batches.
        Summarize the reviewer's findings in critique and copy its gap lines into gaps. Update this round in place.
        If the proposer found no new grounded task after the latest feedback
          AND the reviewer finds no actionable gap in scope: finish exhausted.
        If a fully executed follow-up batch leaves a gap and no other grounded approach remains, ask the user whether to keep sampling or accept the gap. Wait for their decision.
        If a blocker prevents further progress: try a recoverable fix;
          if none succeeds, finish blocked and name the missing prerequisite.
        Otherwise forward the reviewer's gap lines unchanged. Omit case assignments and rankings.
        Save the reviewed round and run status together. If still running, GOTO PROPOSE.
```

## Proposer prompt

### Inputs

- From the orchestrator at startup: the agent's source folder, which behaviors to test, any limits on actions, and pointers to sources outside that folder.
- Discover from those locations: the instructions the agent actually uses, its tools, any existing user conversations, how to send it a message, and how to reset its test data. The orchestrator passes along any existing IntellAgent environment and model configuration. You own setup when starting from scratch.
- On later rounds: earlier tasks and the reviewer's open questions, forwarded by the orchestrator. Start round one without them.

### Outputs

Return tasks to the orchestrator. Supply the native event and its sources before dispatch, then return the execution result. Include delivered turns, observed tool calls and results, and relevant final state. Cite the original target-session evidence so the orchestrator can verify it. Redact secrets and private identifiers.

After every generated event has a recorded execution outcome or a specific blocker, consider the remaining sources and decisions against the accumulated executions. Claim exhaustion only when you can identify no further grounded task. Return an empty task list and explain what you considered. If a prerequisite prevents progress, identify it as a blocker.

### Process

```text
SETUP    Reuse the available IntellAgent installation or install upstream IntellAgent with uv in an isolated environment.
         Configure its model provider using the run's existing credentials. Report missing access to the orchestrator.
         Inspect how the target receives a message, retains session state and accesses its tools.
         Configure stock IntellAgent with the source evidence and connect the target to SimulatorExecutor.
         Use the installed version's custom_environment and custom_chatbot guides as needed.
         Start with upstream dataset and concurrency settings. If you use a small batch to
         verify the connection, restore normal generation settings after the check.
         num_samples is the total for the loaded dataset, including existing records.
         To extend it, raise that target or start a new batch dataset. Allow enough
         iterations to replace failed proposals. A full batch or an iteration limit
         says nothing about coverage. Size dialogue concurrency separately according
         to isolated sessions and observed provider capacity.
         Verify the connection on the first execution: check that the target session received the
         simulated user's message and produced the reply in the trace. Reuse this setup across rounds.

SEED     When historical traces are available, read the user's goal, starting conditions and
         decisions across turns. Give IntellAgent redacted descriptions of these as starting points.
         Let it vary the conversation. Derive success from the user's goal and current policy:
         a historical reply or tool result may itself have been wrong. Cite the source file,
         conversation and relevant turns in each derived task's sources.

GENERATE Give IntellAgent the source evidence and any open questions. Use load_dataset to generate
         scenarios for this round. Let the scenario generator choose the concrete situations.
         Check assumptions against the fixture. If generation fails, report the failure.
         Return the complete generated batch in dataset order, including events with fixture problems.
         Wait for saved task IDs and session references. Assess repeated decisions from the delivered
         traces when deciding whether to generate another batch.

EXECUTE  Load the authorized event from run.json into IntellAgent. If using a cached dataset, compare the full event with the saved event before dispatch. Use the assigned session reference to retain evidence. Reset the fixture and use run_simulation against the real target.
         Store only turns observed in this execution under execution.turns.
         Execute directly within scope. Retain state across turns within the task.
         Connect IntellAgent's simulated user to the target's normal message entry point.
         Pass through actual guest-visible events, such as a delivered verification text.
         Keep the generated goal intact. If the guest stops early or takes another branch,
         record what happened and let the reviewer identify the gap. Leave follow-up
         requests and choices to the simulated user.
         If execution is unavailable before delivery, return blocked with empty turns.
         If execution fails later, return failed with the verified partial trace.

RETURN   Send the results to the orchestrator. On the next handoff, GOTO GENERATE.
```

## Reviewer prompt

### Inputs

- From the orchestrator: which agent behaviors are being tested, where to read the agent's instructions, tool descriptions and any existing user conversations, and the results across all batches.
- On later rounds: earlier results, outstanding questions, and the proposer's explanation if it could find no new task. Use the conversations produced during the run as evidence of what actually happened.

### Outputs

Return one line per actionable gap, using these four fields:

```text
source | closest executed trace | unanswered question about user behavior | observation that could answer it
```

If nothing relevant has run, say so in the trace field. If no actionable gap remains, return an empty gap list and a short conclusion naming the scope and supporting evidence. IntellAgent generates the scenarios. The proposer runs the generated batch.

### Process

```text
COMPARE  Read intended behavior from the saved event. Compare source-backed user choices with what the delivered turns and observed state establish.
         For historical traces, compare distinct user goals and decisions with the new executions.
         Cite uncovered decisions even when the same opening request has already been tested.
         If only part of the collection was reviewed, identify that subset and what remains.
         Revisit earlier gaps. Distinguish a demonstrated target failure, an unexercised decision,
         and a fixture or provider failure that prevented observation.

EXPLORE  Ask which change in a user's choice or circumstances could change the correct outcome.
         For each unanswered question, cite its source and closest trace and identify
         the observation that would settle it.

RETURN   Send the gap lines or the scoped conclusion to the orchestrator.
         Leave task assignments, execution instructions and rankings out of the handoff.
```

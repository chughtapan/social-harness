# Background installation and review

Launch the first job immediately once the target, permitted evidence and
scope are clear. Use the agent platform's background task facility. Keep
the foreground open for decisions and progress. Verify the job ID, workspace,
access, status and where results appear. Report unavailable facilities and
failed jobs on the checklist. Never run this on an enforcing deployment.

Offer recurring autonomous review separately. Explain provider usage,
where data will run and that validated changes can go live within the
approved shadow scope. If enabled, use the chosen cloud agent, scheduler
or cron-backed agent runner every 24 hours unless the operator chooses
another interval. Confirm registration, timezone and next run. Use platform
job controls and harness revision history. Keep secrets in the job's
approved environment.

## Prompt for the first and recurring runs

Fill in the deployment, paths and agreed limits. Use this prompt for
both runs. Give the job access to setup and its references.

> Review the Social Harness shadow deployment <deployment>. Read <checklist>,
> the approved operator requirements <source>, the serving configuration
> and authorized evidence <locations>. Stay within <scope and cost limits>.
> Prepare authorized evidence immediately. If no service is running,
> report progress and wait for the connection before live checks. Verify
> shadow mode and explicit publication scope before writing. On the first run,
> establish initial monitoring. On subsequent runs, review new inputs using
> the harness's supported interfaces.
>
> Follow the setup skill's “Coordinate the skills” section. Invoke the
> installed trace-collection, norm-synthesis and calibration skills as
> applicable. Respect documented constraints and preferences. Return
> unresolved business decisions to the operator. Separate agent errors
> from issues that norms or synthesis can address.
>
> Evaluate candidates and autonomously publish only validated improvements
> within the authorized shadow scope through the [management interface](configuration.md#publish).
> Confirm which revision is serving. Verify affected behavior in
> <dashboard>. Update <checklist> with evidence links, changes, pending
> decisions and next actions. Report milestones to <operator session>.
> Never change the business agent, expand scope, enable enforcement or
> initiate an update in response to an individual alert.

## Coordinate the skills

1. Inspect authorized conversations. If more are needed, ask whether to
   collect live shadow traffic, run isolated [trace collection](../../trace-collection/SKILL.md)
   or do both concurrently. Explain data and tool access, time and cost.
   For isolation give the skill the target, safe environment, permitted
   actions and output location. Follow its fresh-session instructions.
   Keep its run.json separate from live evidence.
2. Invoke [norm synthesis](../../norm-synthesis/SKILL.md) with the approved
   conversations, policy, preferences, current norms, agent instructions
   and isolated evaluation access. Business constraints govern the norm.
   Customer requests are trial inputs. Link its study record, candidate
   files and outcomes. Ask about unresolved choices. Record agent errors
   separately. Leave synthesis and evaluation to that skill.
3. Load validated, in-scope norms and [enable inference](configuration.md#infer-types-from-plain-text)
   for approved plain text. Verify fresh classifications before calibration.
   Keep collecting while evidence is insufficient.
4. [Select signatures](configuration.md#select-signatures). Use approved signatures or invoke the installed calibration skill with
   reviewed legitimate traffic, observed types, expected load and the
   agreed alert budget. Exclude attacks, validation and synthetic traffic.
   Review outputs before publication. If unavailable, record the missing
   dependency and affected checks. Never invent thresholds or reimplement
   a specialist's procedures. Verify the resulting [checks](validation.md).

## Resume after a pause

Record the reason and next action. Schedule one platform reminder for
24 hours later unless the operator specifies another time. Verify its ID
and due time. Report a scheduling failure explicitly. Use this prompt.

> Resume Social Harness setup for <deployment> from <checklist>. Review
> completed checks, why work paused and any changed prerequisites. Show
> the current state, ask for outstanding decisions and continue from the
> first unresolved step. Recheck affected items. Keep the agreed scope.

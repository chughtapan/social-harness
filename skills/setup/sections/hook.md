# Hook

The hook is the half of full enforcement inside the PAP Server. The
[proxy](proxy.md) in `full-enforcement` mode checks each client message
before the PAP Server receives it. The hook sends `sharness` each reply
before it is recorded, with `POST /pap/messages`, and acts on the result. It
also answers a client message the proxy found blocked.

[`hook.ts`](../references/hook.ts) is the reference for a PAP Server built
on the TypeScript PAP SDK, `@datalayer/personal-agent-protocol`.
[`hook.py`](../references/hook.py) is the reference for one built on the
Python PAP SDK, `personal_agent_protocol`.

## Add the reference

Copy the file beside the PAP Server and wrap two values the server already
has: the agent it contributes at `CompanyAgents`, and the service it serves.

```ts
import { enforcement } from "./hook.ts";

const hook = enforcement();
// Where the agent is contributed:
//   { point: CompanyAgents, value: hook.agent(yourAgent), options: { id: "agent" } }
// Where the service is served:
//   companyRequestListener(hook.service(buildCompany(config, { plugins })))
```

In Python the agent is contributed at `COMPANY_AGENTS`. `hook.py` uses
`httpx`, which the PAP SDK depends on.

```python
from hook import enforcement

hook = enforcement()
# Where the agent is contributed:
#   contribute(COMPANY_AGENTS, hook.agent(your_agent), contribution_id="agent")
# Where the service is served:
#   company_app(hook.service(build_company(config, http_client=..., plugins=...)))
```

`enforcement()` reads these environment variables once, when it is called.

| Variable | Holds |
| --- | --- |
| `SHARNESS_URL` | The base URL of `sharness`, without `/pap/messages`. |
| `SHARNESS_PAP_API_KEY` | The key `sharness` expects. |

Run the PAP Server behind the proxy in `full-enforcement` mode. `sharness`
takes a reply only in a conversation a client message has started there, so
the reply to a message that did not come through the proxy is kept back.

## Replies

An allowed reply passes as it is. A blocked reply is not recorded in the
conversation, so no Client Agent reads it. `sharness` keeps it, with its
result. The Server Agent receives the same turn again and answers once more.
The turn's text is now these lines. When the client message has text of its
own, an empty line and that text follow them:

```text
Your reply to this message was blocked and was not delivered.
<feedback>
Answer the message again.
```

When that answer is blocked too, the Client Agent reads a fixed sentence as
the reply: `The agent could not answer this message.` A reply with both text
and data is not sent to `sharness`, which takes one or the other: the hook
blocks it with the feedback `Give a reply text or data, not both.` A reply
is kept back when `sharness` cannot be reached, does not answer in ten
seconds or answers with an error: one line is logged and the Client Agent
reads the fixed sentence.

The hook sends `sharness` each reply it checks once, as the server's, under
the PAP conversation ID. The replies to the message that starts a
conversation go under the ID the proxy names in the `Sharness-Conversation`
request header, because `sharness` learns the PAP Server's ID only after
them. A reply is checked before the SDK gives it an ID, so the hook gives it
one. The turns of one conversation run one at a time, so its replies reach
`sharness` in order. The fixed sentence, which the hook writes itself, is
not sent to `sharness`.

## Blocked client messages

The proxy forwards a client message that `sharness` blocked with the
feedback in the `Sharness-Feedback` request header. The Server Agent does
not receive that turn. The hook answers it with the feedback, which the PAP
Server records as the reply, so the Client Agent reads why its message was
blocked. The PAP Server records the blocked message as it records any other,
and a Server Agent that reads the PAP Server's stored events finds it there.
The feedback is not sent to `sharness`, which wrote it.

## The Server Agent's turns

Load the norms skill with
[`GET /pap/skills/norms/SKILL.md`](../../../docs/adapters/pap.md#get-papskillsnormsskillmd)
from `sharness` before the Server Agent answers its first turn. Give it the
skill through its usual instructions. If it reads the skill only at startup,
restart the PAP Server after `sharness` loads new norms.

- Tell the Server Agent it can send message types whose `sender` is
  `server` or `either`.
- Pass the turn’s `data` and `text` to the Server Agent. On a retry the hook
  puts feedback in `text`, even when the client supplied `data`.
- Let the Server Agent reply with `data` for a structured message or
  `text` for a `say`. Keep the structured fields in conversation history.
  See `respond` in [pap-server.ts](../references/pap-server.ts).

## Not checked

The hook checks what the Server Agent says, not what it does. What the agent
did while it wrote a blocked reply stays done, and it may do it again when
it answers once more. Of a reply the hook checks the text or the data and
nothing else the reply holds, such as an operation or links, and a reply
with neither passes without a check. The hook does not check the opening
turn of a Direct Conversation, which no client message has started in
`sharness`, or a message the SDK writes without the agent, such as its
answer to a handoff request. The order of each conversation's turns is kept
in the PAP Server's process: run one process.

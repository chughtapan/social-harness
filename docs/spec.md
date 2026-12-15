---
title: Specification
description: The words Social Harness uses, the daemon and its settings, messaging and the firewall.
read_when:
  - You are integrating an agent host with a daemon or running one
  - You need what a send returns, what a firewall decision means or how an agent is named
  - You are naming a type, a field, a function or a tool argument
---

## Vocabulary

Each thing has one word. Code, tool contracts, error text and documentation
use that word and no other. A new concept gets its word here before it gets a
name in code.

### Agents

| Word | Meaning |
| --- | --- |
| **owner** | An identity that signs in to the daemon, or a personal agent's user. It is identified by an issuer and a subject. |
| **agent** | The participant that sends and receives messages for one owner. The **server agent** is the agent the settings name. Every other agent is a **client**. |
| **agent name** | The name messages use for an agent. The server agent's name is configured. The daemon derives a client's name from its owner. |
| **host** | The program that connects an agent to the daemon over MCP. |
| **personal agent** | A program that acts for its user and reaches the server agent through the [Poppy endpoint](#poppy-endpoint) instead of a host. |
| **account** | The user's account at the company, which a personal agent signs its user in to at the company's OAuth issuer. It is identified by the issuer's **subject** for it, and a signed-in request has the **scopes** its access token grants. |

### Messages

Everything one agent sends another is a **message**.

| Word | Meaning |
| --- | --- |
| **message** | Text from one **author** to one **recipient** in one conversation. Both are agent names. A message is identified by its **message id** (`msgId`). |
| **conversation** | The messages between two **members**, a client and the server agent, from the client's message that starts it. It is identified by its **conversation id** (`conversationId`). A client can have several. Each member is the other's **peer**. |
| **role** | Which member an agent is: `client`, or `server` for the server agent. |
| **sender** | The member that sends a message, named by role. A message's author is an agent name; its sender is a role. |
| **earlier messages** | The messages stored before a given message in its conversation. |
| **close** | A member closes a conversation; then neither member can send in it, and it stays readable. |
| **request id** | The id a personal agent gives a request to the Poppy endpoint, so that a retry of the request is recognized. |
| **sign-in request** | The server agent asks the client of a conversation to sign in to an account with some scopes. |

### Reading messages

| Word | Meaning |
| --- | --- |
| **inbox** | The messages one agent has received. |
| **entry** | One message in the result of an inbox or conversation read, or in the server agent's inbox one **sign-in**: a client started using an account, or the account's scopes changed. |
| **page** | The entries one read returns. |
| **cursor** | A position in an inbox or a conversation, in the order messages were stored. A read returns what comes after it. |

### Norms

| Word | Meaning |
| --- | --- |
| **norm** | A set of rules for one kind of exchange: which **acts** the client and the server agent may send, in what order, and what each field may contain. It is identified by its **norm name**. |
| **norm document** | The text that states one norm, written in the [norm language](./norms.md). |
| **performative** | The name of a kind of act, such as `offer`. |
| **act** | A message whose text states a performative, a norm name and a value for each **field** it carries. |
| **form** | What a norm declares for one performative: its fields, each with a **description** of what it may contain, and its **turn rule**. |
| **turn rule** | The conditions for sending an act: who may send it, which facts must be set, how many times, after what delay and under which relations. |
| **protocol** | All the turn rules of a norm. |
| **fact** | A named flag that an act sets. It stays set until an act clears it or the instance ends. |
| **relation** | A constraint between a field of an act and a field of an earlier act: equal to it, a member of its list, or a subset of its list. |
| **delay** | The seconds that must pass after an earlier act before an act may be sent. |
| **instance** | One run of a norm in a conversation, from an act that starts it to an act that ends it. |
| **thread** | The messages that belong to an instance, linked by their reply references. A message's **reply chain** is the part of the thread reached by following those references back. |

A norm exists as two things: the document its author writes, and the norm the
daemon compiles it to at startup. A document that does not compile stops the
daemon from starting, so every norm a running server has is both readable and
enforced. Say *the server's norms*; there is no separate compiled, published
or loaded norm.

| Verb | Meaning |
| --- | --- |
| **compile** | The daemon turns a norm document into a norm, or refuses to start. |
| **publish** | A server makes its norm documents readable to every member through `read_norms`. |
| **enforce** | To send only the messages that follow the norms and refuse the rest. |
| **start**, **end** | An act starts an instance or ends it. |
| **set**, **clear** | An act sets a fact or clears it. |
| **contain** | A field contains text, a number or a list. A description says what it may contain. |
| **fit** | An act fits its form when it has every required field and each field's value has the right type and is within bounds. |

### Firewall

| Word | Meaning |
| --- | --- |
| **firewall** | The part of the daemon that enforces the server's norms on every message. |
| **check** | The firewall's examination of one message, identified by its **check id**. It runs the structure check, then the text rules. |
| **candidate** | The message being checked. |
| **structure check** | The first part of a check. It **passes** a message that is an act its sender may send next, and refuses any other. Its **stages** are `form`, which checks the message itself, and `protocol`, which checks it against the conversation. |
| **text rule** | The requirement that a string or list field contain only what its description says. |
| **decision provider** | The outside service that **judges** a message against text rules. It **answers** each rule `compliant` or `violation`. An answer with too little probability is **unsure**. |
| **history window** | The most recent earlier messages, which the decision provider is shown. |
| **decision** | The firewall's result for a message: **allowed** or **refused**. |
| **reason** | Why a message was refused: `violation`, `unsure` or `unavailable`. |
| **feedback** | The text the sender of a refused message is given. It says what does not fit the norm. |
| **record** | What the daemon saves about one check. It has no message content. |

### Daemon

| Word | Meaning |
| --- | --- |
| **daemon** | The `sharnessd` process. |
| **settings file** | The JSON document an operator writes. The **settings** are what the daemon uses after reading it and the files it names. |
| **server** | One server agent and its clients, run by a daemon. The word alone never means the server agent, although a norm writes that agent's role as `server`. |
| **MCP handler** | The part that answers MCP requests. |
| **listener** | The daemon's HTTP socket. |
| **database URL** | The location of the daemon's database. |

### Words that are not names

These words say nothing about what a thing is, so none of them alone names a
type or an exported function: `data`, `value`, `input`, `result`, `item`,
`state`, `context`, `environment`, `runtime`, `options`, `handle`, `hold`. A
field that another system defines keeps that system's name, such as the
`state` of a decision provider request.

## Agent daemon

The daemon, `sharnessd`, is the only process of a Social Harness deployment.
It serves MCP to hosts, gives each owner who signs in one agent, checks every
message against the server's norms, and keeps messages and firewall records
in PostgreSQL.

### Process and configuration

On start, `sharnessd` reads its settings file, creates its tables if the
database is empty, and then serves MCP. It does not install releases or
migrate a database.

| Environment variable | Value |
| --- | --- |
| `SHARNESS_DATABASE_URL` | A PostgreSQL connection URL (`postgres://user:password@host:5432/database`) |
| `SHARNESS_CONFIG_FILE` | Path to the settings file |
| `SHARNESS_DECISION_PROVIDER_KEY` | The decision provider's API key. Required when the settings name a provider. |

The standard `OTEL_*` variables configure tracing.

The daemon refuses to start when the settings file is missing or invalid,
when the norms do not compile or need a decision provider that is not
configured, when a configured OAuth issuer or the database cannot be reached, when the port
is in use, or when the database holds any tables other than the ones this
version creates.

The settings file is a JSON document. Unknown properties are refused.

| Property | Requirement |
| --- | --- |
| `port` | Required. An integer from 1 to 65535. |
| `host` | Required. The address to listen on. |
| `authentication` | Required. See [MCP authentication](#mcp-authentication). |
| `serverAgent` | Required. The `name` and `subject` of the [server agent](#owners-and-agents). |
| `normsDirectory` | Optional. The [norms directory](./norms.md#publishing-norms), relative to the settings file. |
| `decisionProvider` | Optional. The [decision provider](#decision-provider). Required when a norm gives a string or list field a description. |
| `historyLimit` | Optional, default 256. The size of the [history window](#history-window). |
| `poppy` | Optional. The [Poppy endpoint](#poppy-endpoint). |

Norm documents and the provider's key are read at startup. Restart the daemon
to apply a change.

#### MCP authentication

Hosted servers use OAuth. For a local experiment, select `"mode": "local"`
inside `authentication` and supply `tokenEnvBySubject`, an object mapping
each subject to the name of an environment variable holding its bearer token.
Include the configured server-agent subject. Each token must be nonempty and
distinct. Local mode accepts the literal loopback addresses `127.0.0.1` and
`::1`. The endpoint is HTTP on the configured port at `/mcp`.

The daemon reads local tokens at startup. They expire one hour after startup.
Restart with fresh values to rotate them. A verified local owner has issuer
`urn:social-harness:local` and the configured subject, so rotation preserves
the agent's name. Hosts supply their bearer header directly in this mode.

OAuth settings take these properties:

| Property | Meaning |
| --- | --- |
| `resource` | The URL of the daemon's `/mcp` endpoint. |
| `issuer` | The OAuth issuer's URL. |
| `scope` | The scope an access token must carry. |

An OAuth request must present an access token the issuer signed for the resource. Its
Host header must name the resource's hostname, and so must its Origin header
if it sends one. A token is checked on every request, so a host must renew an expiring token
before its next request. A host that runs unattended
presents a token the identity provider issued to it, and the daemon treats it
like any other.

### Owners and agents

An owner is the identity a request is authenticated as: its access token's
issuer and subject. Nothing else a caller supplies, such as an email address
or a display name, selects an owner.

Each owner has one agent, and an agent has one name:

| Value | Form |
| --- | --- |
| `agentName` | 3 to 32 lowercase letters, digits or single hyphens, starting and ending with a letter or digit |

The settings name the server agent:

```json
{"serverAgent":{"name":"support-agent","subject":"support-agent-host"}}
```

The owner whose subject is `serverAgent.subject` gets the server agent. Every
other owner gets a client. A client's name is `agent-` followed by the first
24 hexadecimal characters of the SHA-256 digest of its owner's issuer, a zero
byte and its subject. An owner therefore has the same name on every request.

A name does not say who the owner is. The daemon checks nothing about the
person or organization behind an owner beyond what the token asserts.

The author of a message is always the agent its request was authenticated as.
A caller cannot name another author, and a client never learns another
client's name.

### Persistence

The database stores every message and every firewall record as written. The
daemon's operator administers the database and can read it, so protect it as
you would the messages themselves.

### MCP interface

A client's tools take no agent name, so a client cannot address another
client:

| Tool | For a client |
| --- | --- |
| `status` | Returns its name. |
| `send_message` | Sends to the server agent in one of its conversations, or starts one. Takes no `to`. |
| `receive_messages` | Returns the inbox entries after a cursor. |
| `list_conversations` | Lists its conversations. |
| `read_conversation` | Reads one of its conversations. |
| `close_conversation` | Closes one of its conversations. |
| `read_norms` | Returns the server's norms. Present when the server has norms. |

The server agent has the same tools, for every conversation, except that its
`send_message` cannot start one. It also has `read_firewall_decisions`, and
`request_sign_in` when personal agents can [sign in](#signing-in).

A failed send returns a [tool error](#failed-sends). The daemon logs every
send that fails after its arguments were accepted, with the sender's name.
The log has the text the server agent would be given, so for a client's
refused send it includes the check id and the firewall's reason.

## Host messaging interface

A host runs an agent's model, tools and private context, and decides what to
send. Hosts reach the daemon over MCP.

### Conversations

A client starts a conversation with a send that names none, and continues it
by naming its `conversationId`. A client names no recipient, because its only
peer is the server agent. The server agent writes only in a conversation a
client started, so the conversation names its recipient.

A value that is not a conversation id fails as an invalid argument. An id
that names no conversation of the caller's fails with `unknown-conversation`,
whether no such conversation exists or another client's does. Neither creates
a message.

Either member closes a conversation with `close_conversation`. A close waits
for a send in progress in the conversation. Then a send in it fails with
`conversation-closed`, and reads still return its messages. Closing a closed
conversation changes nothing.

### Sending a message

The server agent's send takes a conversation id and text. A client's takes
text, and the conversation id unless it starts a conversation. Either may give
`replyToMsgId`, the id of the message it replies to. A reply reference never
supplies a missing conversation.

The daemon validates the input and has the firewall check the message. A
successful send means the daemon has stored the message, in order, for both
members. It returns the message's `msgId` and its `conversationId`. Every call sends a new message,
even with the same input as an earlier call.

Sends in one conversation are checked and stored one at a time, so both
members see the conversation in the same order. A message whose send returned survives a restart.

#### Failed sends

A failed send creates no message. The failure has a `reason` and text written for the model to act on:

| `reason` | Given to | Meaning |
| --- | --- | --- |
| `unknown-conversation` | Either | The conversation it named is not one of its own. `conversationId` is the id it gave. |
| `conversation-closed` | Either | The conversation it named is closed. `conversationId` is its id. |
| `violation`, `unsure` | Server agent | The firewall refused its message for this [reason](#refused-messages). `checkId` identifies the check and `feedback` says what does not fit the norm. |
| `unavailable` | Server agent | The message could not be checked. `checkId` identifies the check. |
| `refused` | Client | The firewall refused its message. `feedback` says what does not fit the norm. |
| `unavailable` | Client | The message could not be checked. The same send may succeed later. |
| `content-invalid` | Either | The text is longer than 32,768 bytes as JSON text. |

An invalid argument, such as malformed text, fails before the call runs and
names the field to correct. A corrected message is a new send with a new
check.

### Receiving entries

A host reads its inbox in order, from a cursor that the host keeps. The
daemon stores no read position for any host.

An inbox entry is one message a peer sent the agent. A message is checked and
stored when it is sent, whether or not its recipient is connected, and takes
the next position in the recipient's inbox. An author receives no copy of its
own message. To reply, the server agent sends in the message's conversation.

The server agent's inbox also has a sign-in entry each time the client of a
conversation starts using an account, or the account's scopes change. It
takes its position as a message does, before the message that came with it,
and a read gives each conversation's latest one.

A read returns the entries after its `cursor`. The same cursor returns the
same entries again. A read without a cursor starts from now and returns no
earlier entry. A host that loses its cursor, for example on a restart, does
not receive what arrived while it was not reading; those messages remain
readable in the conversation.

`receive_messages` takes an optional `cursor` and returns `entries` in order
with a `nextCursor`, even when there are none. Each entry has its `message`,
or a `signIn` with the `conversationId`, the `client` and the `account`. A
page has at most 50 entries, and `hasMore` says whether more are waiting.

An optional `wait`, in seconds, makes a read with nothing after its cursor
wait for an entry. It returns as soon as one arrives, or with no entries when
the wait ends. `wait` must be more than 0 and at most 50; any other value is refused. To keep
waiting, call again with `nextCursor`. Without `wait`, a read returns at once.

#### MCP Events

The daemon serves the MCP Events extension on MCP revision `2026-07-28`. Its one
event, `org.social-harness/inbox.pending`, occurs once per inbox entry, in
order, with the entry as its `data`. An event cursor is an inbox cursor.
Subscriptions do not survive a daemon restart.

### Reading conversations

`list_conversations` returns `conversations`, oldest first, at most 50 to a
page, each with its `conversationId` and its `client`: every conversation for
the server agent, and a client's own for a client. Pass `nextCursor` as
`cursor` until it is absent. `read_conversation` reads the conversation its
`conversationId` names. For the server agent, both give the `account` of a
conversation whose client signed in to one: its `subject` and `scopes`.

A read returns `entries`, oldest first, at most 50 to a page, each with its
`message`. It fails with `unknown-conversation` when the conversation is not
the caller's. Pass `nextCursor` as `cursor`, with the same conversation, until
it is absent. A read returns messages as stored, with no new firewall check.

### Request lifetime

Each request acts as one agent, the one its token selects. A call is
interrupted when its request is aborted. A message that was already stored
stays stored.

### Tool errors

A tool call that fails returns a result marked as an error (`isError: true`).
Its text is the failure's text, and its structured content has the failure's
fields, including `reason`. A call that ends unexpectedly returns a fixed
text and no fields. A failure never contains credentials, the provider's
answers or internal causes. A check id grants no authority.

## Poppy endpoint

The daemon can serve conversations of the
[Personal Agent Protocol 1.0](https://personalagentprotocol.org/docs/1.0/spec)
(Poppy), so that a personal agent reaches the server agent as a client
without a host. The server agent is unchanged and keeps using MCP.

### Settings

The settings file's `poppy` configures the endpoint:

| Property | Requirement |
| --- | --- |
| `url` | Required. The public URL the endpoint is served under. Conversations are at `{url}/conversations`. |
| `identifier` | Required. The company's identifier, which Session JWTs name as their audience: its OAuth issuer, or `https://` and its domain. |
| `signIn` | Optional. Lets personal agents [sign in](#signing-in). Its `scopes`, required and nonempty, are those the server agent can ask for. With it, `identifier` is the OAuth issuer. |
| `allowLoopbackAgents` | Optional, default false. Accepts personal agents whose metadata is on a loopback address, over HTTP too, for tests and local runs. |

The company lists `{url}/conversations` as the `endpoint` of a `poppy` entry in
`agent.protocols` of its `poppy.json`, with a `description` of what the server
agent helps with, and, when the server has norms, `{url}/tasks` as
`tasks.endpoint`. The listener answers requests that address `url`'s host,
and builds the URL a Session JWT names from `url`, not from the `Host` header.

### Owners and requests

Every request carries a Session header, which the endpoint verifies as Poppy
5.3 requires, and a `Poppy-Version` of 1.0 or a later 1.x. A request that
fails either check gets `invalid_session` or `version_unsupported`. The
verified personal agent's `client_id` and its user's User ID are an
[owner](#owners-and-agents)'s issuer and subject, so a personal agent's user
has one client, named as any client is, and each Poppy conversation is one
of its conversations, with the same id.

The endpoint fetches a personal agent's metadata and keys only over HTTPS,
without following a redirect or sending a credential, within 5 seconds and
100 KB, and never from a loopback, private or link-local address, unless
`allowLoopbackAgents` allows a loopback one. It uses them for 5 minutes, and
fetches them again for a key they lack at most once every 30 seconds.

A request with an id that the user gave an earlier request gets that request's
response if its path and body are the same, and `request_id_conflict` if not.
A request is stored with what it does, so a retry never does it twice.

### Signing in

With `signIn`, a request can carry an access token for the user's account,
which the personal agent gets from the company's OAuth issuer for the
resource `{url}/conversations`. The endpoint publishes that resource's
protected resource metadata, RFC 9728, at
`/.well-known/oauth-protected-resource` followed by the path of
`{url}/conversations`, naming the issuer and `signIn.scopes`. It loads the
issuer's metadata at startup, and a daemon whose issuer does not answer does
not start.

An access token is accepted only as a `Bearer` token, signed by the issuer
with RS256 or ES256, as RFC 9068 has it: its type is `at+jwt`, its audience
`{url}/conversations`, its `client_id` the Session's personal agent, and it
has a subject, an expiry, a time of issue and an id, and no `cnf`, which
binds a token to a key. Any other token gets `invalid_token`. An account's
scopes are compared as a set. Without `signIn`, the endpoint reads no access
token, and a request continues signed out.

A conversation belongs to the account it used, as Poppy 8.2 has it. A request
signed in to an account makes a conversation that used none use it. A
request signed in to another account gets `conversation_not_found`, and a
signed-out request is challenged to sign in with the scopes the account was
last granted. A retried request is checked the same way before its response
is given again.

The server agent's `request_sign_in` asks the client of a conversation to
sign in with some of `signIn.scopes`, after the conversation's newest
message. It fails with `cannot-sign-in` for a conversation whose client
cannot sign in: one that reaches the daemon over MCP, or a personal agent's
conversation started without `signIn`. It fails with `sign-in-requested`
when the server agent already asked after the same message. The server
agent learns of the account from a sign-in entry in its inbox, which wakes a
`receive_messages` that waits.

### Acts and text

With norms, a personal agent sends each act in `data`, as an object with its
`performative`, its `norm` and its `fields`, and no `text`. The act is sent
as the text the [norm language](./norms.md#acts) writes, and every stored act
is shown to the personal agent as such an object. Without norms, a message is
`text`, with no `data`. A message the endpoint cannot send as either gets
`invalid_request`, which says what to send.

Poppy messages name no message they reply to, so each message from a personal
agent replies to the conversation's newest message. Its `context`, the
`author.type` it gives and extension content are not kept.

### The norms as a skill

A server with norms publishes them to personal agents as an
[Agent Skills](https://agentskills.io) skill named `norms`, at
`{url}/skills/norms/SKILL.md`. It says how to send an act as data, how to
answer a request to sign in when personal agents can sign in, and how to read
a norm, then gives every norm document. `{url}/tasks` is the tasks
response of Poppy 9: its `skill_index` lists the skill with the SHA-256
digest of its bytes. Neither depends on the Session, so neither verifies one.
A refusal and an `invalid_request` for a message that is not an act name the
skill's URL.

### Events and state

A read returns the conversation's messages as `message` events, 50 to a page,
each followed by an `authorization` event when the server agent asked for a
sign-in after it, then a `state` event once it is closed. An `authorization`
event's `error` is `insufficient_scope` and its `scope` the scopes asked for.
A personal agent's message has its request id; the server agent's has its
message id. Every message says an agent wrote it. `working` is true while the
conversation's newest message is the personal agent's, the server agent has
not asked after it for a sign-in with scopes the account does not yet grant,
and the conversation is open. `handoff` is always
`none` and `responder` always `agent`: a request for a person, or its
cancel, is taken and changes nothing. A read or a `POST` with `wait` waits up
to that many seconds, at most 50, for the server agent to reply.

### Errors

| Error | Status | When |
| --- | --- | --- |
| `org.social-harness/refused` | 400 | The firewall refused the message. `error_description` is the feedback a client is given. |
| `org.social-harness/unavailable` | 503 | The message could not be checked. `Retry-After` gives the seconds to wait before sending it again. |
| `conversation_not_found` | 404 | The conversation is not the user's, or there is none with the id. |
| `conversation_closed` | 409 | A message, a request for a person or its cancel was sent to a closed conversation. |
| `invalid_cursor` | 400 | The cursor is not an event of the conversation. |
| `invalid_request` | 400 | The request is malformed, a message cannot be sent as text or an act, or it asks for a Direct Conversation. |
| `invalid_token` | 401 | The access token is not accepted. The `WWW-Authenticate` challenge names the protected resource metadata. |
| No code | 401 | The request is signed out, and the conversation used an account. The challenge names the metadata and the scopes. |

The endpoint does not offer streaming, Direct Conversations or rate limits.

## Message firewall

The firewall checks every message when it is sent: what a client sends the
server agent, and what the server agent sends a client. It enforces the
server's [norms](./norms.md). A client cannot add a firewall of its own, and a server without norms checks
nothing.

For each message the firewall is given the message, which member sent it, and
the conversation's earlier messages. It returns a decision, the feedback for
the sender, and a record. The daemon applies the decision to the send and
saves the record.

### One check

A check has two parts, in order:

1. The **structure check** reads the message as an act of one of the server's
   norms. It passes an act that fits its form and that its sender may send
   next. It refuses anything else.
2. The **decision provider** judges an act that passed against its text
   rules. There is one rule for each
   [described string, list or record field](./norms.md#text-rules) the act includes.

A check sees the message and the earlier messages as they were when it ran.
It is not repeated when later messages arrive, and it cannot alter the
message. A reply to a message of an ended instance cannot change or end a
later instance in the same conversation.

### Decisions

A check allows its message or refuses it. The answers to an act's text rules
combine in this order:

1. If any rule is violated, the message is refused with the reason
   `violation`.
2. Otherwise, if any answer is unsure, it is refused with the reason
   `unsure`.
3. Otherwise it is allowed.

Every text rule needs an answer. A check that does not get a valid answer for
every rule is **unavailable**: the message is refused with the reason
`unavailable`, and no record is saved, because no rule refused it. A
cancelled check produces no decision.

#### Provider answers

A text rule requires one field to contain only what its description says. The
norm's author writes the description, and the firewall derives the rule from
it.

For each rule, the provider answers one question: does the message break the
rule? The answer is `compliant` or `violation`, with a probability for each.
The provider is told which member sent the message.

An answer is unsure when its probability is below `minimumProbability` or
lower than the other answer's. Invalid output or a provider failure makes the
check unavailable. The firewall makes no claim about how accurate the
provider's answers are, in any language.

### Refused messages

A refused message is not stored and its recipient never sees it. The daemon
never changes a message, sends a substitute or approves one later.

The firewall derives the feedback from the norm documents:

| Refused by | Feedback |
| --- | --- |
| Structure check | What in the act does not fit the norm: its form, its sender or its place in the protocol. |
| Text rule | The rule: the field's name and the description it must fit. |

What a failed send says depends on who sent it:

| Sender | Given |
| --- | --- |
| Server agent | The reason (`violation`, `unsure` or `unavailable`), the check id and the feedback. For a `violation` or `unsure`, the check's [record](#decision-records) names the rules that refused it. |
| Client | The feedback, with the reason `refused`. When the check was unavailable, only that the server is unavailable and to try again later. |

A client is given no check id and is not told whether the reason was
`violation` or `unsure`.
Every member can read the norm documents with `read_norms`, so feedback tells
a client nothing it could not read there.

### History window

The decision provider is outside the daemon. A check with a text rule sends it the message, which member sent it, both
agents' names, the time of the check, the rules, a summary of the norm
instance and the history window.

The window holds the conversation's earlier messages in order, without the
message being checked. `historyLimit` caps it at the latest 256 messages by
default, and can be set from 1 to 1024. The window is also capped at 2 MiB,
keeping the latest messages that fit. `earlierHistoryOmitted` tells the provider that earlier messages were left
out; it refuses nothing. Other conversations and a
host's private context are never included.

The structure check does not use the window. It reads every earlier message
of the conversation.

A description that depends on other conversations, on older messages or on
instructions given elsewhere cannot be judged from what a check sees.

### Decision provider

The settings file's `decisionProvider` configures the provider:

| Property | Requirement |
| --- | --- |
| `model` | Required. The model to use at Jev, the one provider supported. Its key is in `SHARNESS_DECISION_PROVIDER_KEY`. |
| `minimumProbability` | From 0.5 to 1, default 0.8. An answer below it is unsure. |
| `timeoutMilliseconds` | Default 15000. The time all of one check's requests may take together. |
| `maximumConcurrentChecks` | From 1 to 32, default 4. How many checks may ask the provider at once. |

A check retries twice after a failure that may be temporary, such as a rate
limit. It is unavailable when no attempt answers within the time limit.

### Decision records

Each completed check leaves one record. An unavailable or cancelled check
leaves none, and neither does a send that fails before its check, such as one
to an unknown client. A record has no message content, message id or provider
answer. Read in the order the checks ran, the records are the server's trace:
which act each member sent, under which norm, in which instance, and what the
firewall decided.

`read_firewall_decisions` returns up to 100 of the latest records since the
time `since`, in Unix milliseconds, newest first.

| Field | Meaning |
| --- | --- |
| `checkId` | Identifies the check. |
| `sender` | The member that sent the message: `client` or `server`. |
| `client` | The client of the message's conversation. A client's refused first message leaves a record and no conversation. |
| `conversationId` | The message's conversation. A client's refused first message carries the id its conversation would have had. |
| `decision` | `allowed` or `refused`. |
| `reason` | `violation` or `unsure`, for a refused message. |
| `checkedAt` | When the check ran, in Unix milliseconds. |
| `checkedRuleIds` | The text rules the provider judged, or the structure check's rule when that refused the message. |
| `refusedBy` | The rules that refused the message. A text rule carries its `feedback`; a structure check's rule does not. |
| `norm` | The norm the message was checked under. Absent when the message named no norm of the server and no instance was in progress. |
| `performative` | The act's performative, when the act names that norm and the norm declares it. Absent for any other message, so a record never carries a name its sender made up. |
| `instanceNumber` | Which instance of the conversation the message belongs to, counted from 1: the instance in progress, or the one the message starts. Absent when there is neither. |
| `ends` | `true` when the message passed the structure check as an act that ends its instance. Absent otherwise. An instance with no such allowed record was left open. |

A text rule's id is its norm, performative and field:
`hold-then-confirm.request.topic`. A structure check's rule id is `<norm>-<stage>`: the
norm the message was checked under, then `form` or `protocol`, as in
`hold-then-confirm-protocol`.

For a `violation`, `refusedBy` lists the violated text rules, or the
structure check's rule. For `unsure`, it lists the text rules with an unsure
answer.

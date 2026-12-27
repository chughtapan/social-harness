# Proxy

The proxy is a reverse proxy in front of an existing PAP Server. It sends
`sharness` the messages of each conversation with
[`POST /pap/messages`](../../../docs/adapters/pap.md#post-papmessages), in
one of three modes: `shadow`, `client-enforcement` or `full-enforcement`.
The PAP Server needs no change in the first two. In `full-enforcement` mode
it also runs the [hook](hook.md). [`proxy.ts`](../references/proxy.ts) is
the reference.

## Run the reference

Run `node proxy.ts` with Node 24, behind TLS termination, where it can reach
the PAP Server and `sharness`. [Connect](../SKILL.md#4-connect) says how the
requests of the public address reach it. Shadow mode needs no package. The
enforcement modes need the PAP SDK, installed in the proxy's folder in a
package of type `module`:

```sh
npm init -y && npm pkg set type=module && npm install @datalayer/personal-agent-protocol
```

The proxy reads these environment variables once, when it starts.

| Variable | Holds |
| --- | --- |
| `PROXY_UPSTREAM` | The address where the proxy reaches the PAP Server, such as `http://127.0.0.1:8080`. |
| `PROXY_PORT` | The port the proxy listens on, on every interface. |
| `PROXY_PATH` | The path of the conversations endpoint, such as `/poppy/conversations`. The proxy reads messages only in requests to it and to the paths under it. |
| `SHARNESS_URL` | The base URL of `sharness`, without `/pap/messages`. |
| `SHARNESS_PAP_API_KEY` | The key `sharness` expects. |
| `PROXY_MODE` | `shadow`, the default, `client-enforcement` or `full-enforcement`. |

## Requests

In every mode the proxy keeps each request's path, query, body and `Host`,
so the PAP Server verifies the Session the Client Agent signed. It sends
each request once and never retries, because a Session is accepted once.

`sharness` takes an agent's message that has either text or data. The proxy
sends it no other message: none whose `author.type` is `human`, and none
with both or with neither.

## Client messages

In `shadow` mode the proxy forwards every request. It copies a client
message to `sharness` only after the PAP Server, which verifies the Session,
accepts the request with a 2xx response. No response waits for a copy. A
copy that fails is logged, and the message is not copied again. No result
reaches a Client Agent or the Server Agent.

In both enforcement modes the proxy sends `sharness` each client message
before the PAP Server receives it and waits for the result. An allowed
message is forwarded as the Client Agent sent it. When `sharness` gives no
result in ten seconds, the message is not forwarded and the Client Agent
receives HTTP 503 with `temporarily_unavailable`. A message that `sharness`
does not take is not forwarded either: the Client Agent receives HTTP 400
with `invalid_request`. No response names `sharness`.

The Server Agent gets no turn for a blocked message. In `client-enforcement`
mode the proxy does not forward one: the Client Agent receives HTTP 422 with
the error `message_blocked` and the feedback as `error_description`, and
nothing about the message is in the conversation. A PAP client shows its
agent the error and not the description, so a Client Agent built on the PAP
SDK learns that the message was blocked and not why. In `full-enforcement`
mode the proxy forwards a blocked message with its feedback in the
`Sharness-Feedback` request header, and the [hook](hook.md) records the
feedback as the reply in place of the Server Agent's. The Client Agent reads
it as it reads any reply.

### Sessions

The proxy has to know who sent a message before the PAP Server has seen it,
so in both enforcement modes it verifies the Session JWT itself, with the
PAP SDK. It verifies the signature against the keys the Client Agent
publishes, and that the JWT is fresh and signed for this request. It fetches
the keys over HTTPS, from public addresses only, so it needs outbound HTTPS.
A request that fails gets HTTP 400 with `invalid_session`. The audience and
a reused JWT are left to the PAP Server, which checks them for every request
it receives. `sharness` keeps an allowed message that the PAP Server then
refuses.

### First messages

A first message has no conversation ID until the PAP Server accepts it, so
in both enforcement modes the proxy sends it to `sharness` under an ID made
from the sender and the request ID. When the PAP Server accepts the message,
the proxy gives `sharness` the PAP Server's conversation ID as an alias,
with `POST /pap/conversations`, and only then passes the response on. Every
later message goes under the PAP Server's ID. When `sharness` does not take
the alias, the Client Agent receives HTTP 503 in place of the response. The
Client Agent sends the request again, signed anew, with the same request ID,
and the PAP Server answers as it did the first time.

## Replies

In `shadow` and `client-enforcement` mode the proxy sees a reply when a
Client Agent reads it, in the response to a `POST`, in a page of events or
in an event stream, and copies it to `sharness` then. A reply that no Client
Agent reads is not copied, and a reply read late is copied after the client
messages sent before it was read. No response waits for a copy. A copy that
fails is logged, and the reply is copied again the next time it is read. No
result changes what the Server Agent says.

In `full-enforcement` mode the proxy reads no reply: the hook checks each
one. The hook checks the replies to a first message before the PAP Server's
ID has its alias, so with each first message the proxy gives the hook the ID
it sent the message under, in the `Sharness-Conversation` request header.
The proxy removes both headers it writes for the hook from every request a
client sends, in every mode, so only the proxy tells the hook anything.

## Norm discovery

In `shadow` mode the proxy changes no response, so Client Agents discover
what the PAP Server lists and nothing more.

In both enforcement modes a Client Agent discovers the norms of `sharness`
through the PAP Server's own discovery. The proxy adds the skills that
`GET /pap/tasks` of `sharness` lists to the PAP Server's tasks response,
after the PAP Server's own skills, and changes nothing else in it. It asks
`sharness` each time, so it lists new norms without a restart. It learns
where the tasks endpoint is from `tasks.endpoint` in each `poppy.json` the
PAP Server returns, and reads that document from the PAP Server itself when
it has seen none. When the PAP Server names no tasks endpoint, the proxy
answers at the path `tasks` beside the conversations endpoint, `/poppy/tasks`
for `/poppy/conversations`, with those skills alone, without verifying the
Session, and names that endpoint as `tasks.endpoint` in the `poppy.json` it
returns. It sends each `GET` under `/pap/skills/` to `sharness`, which
serves the skill's text there, so that path must reach the proxy at the
public address. When `sharness` does not answer with its skills in three
seconds, the Client Agent receives what the PAP Server itself answers, a 404
when it has no tasks endpoint, and one line is logged.

## Memory and limits

The proxy remembers the result of each message it has sent `sharness`, the
last 100,000, so that it sends each message once: a message that arrives
again, such as a reply a Client Agent reads again, has the result it had. It
keeps this, and the order of each conversation's messages, in memory: run
one process. After a restart it remembers no message, so one that arrives
again is sent to `sharness` again, which records and checks it a second
time.

The proxy does not handle WebSocket upgrades, and it holds each request body
in memory.

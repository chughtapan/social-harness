# Test client

A PAP Server answers only a client whose Session it can verify. The PAP
validator creates such a client, a test agent, and runs PAP's own
conversation tests as it. [`test-client.ts`](../references/test-client.ts)
sends one message that you choose, or reads a conversation, as the same test
agent.

You need Node 24 and a public HTTPS address where you can host two files.

## Create the test agent

1. Make a folder for the test agent and work in it. Clone the
   [Personal Agent Protocol repository](https://github.com/personal-agent-protocol/personal-agent-protocol)
   into it as `pap`.
2. Create the test agent. The validator keeps it in `.poppy`:

   ```sh
   node pap/kit/company/validate/index.ts keygen --base-url https://<host>/<path>
   ```

3. Host `.poppy/agent.json` and `.poppy/jwks.json`, unchanged, as
   `https://<host>/<path>/agent.json` and `https://<host>/<path>/jwks.json`.
   The PAP Server fetches them from there, and so does the proxy with
   enforcement, so both must be able to reach that address. Keep
   `.poppy/private-key.jwk` to yourself.

A PAP Server that admits only approved Client Agents refuses the test agent
with `invalid_session`. Ask the owner to admit its `client_id`, from
`.poppy/config.json`, for the test, and to remove it afterwards.

## Run PAP's conversation tests

```sh
node pap/kit/company/validate/index.ts check https://<public address> --only conversations.
```

`--only conversations.` keeps to the tests whose names start that way. Run
them once before you connect and once after, and compare the two runs. In
shadow mode, connecting changes no result.

With enforcement these results change, because `sharness` takes a message
with either text or data. Any other change is a fault in the setup.

| Test | Result with enforcement |
| --- | --- |
| `conversations.follow-up` | Fails with `invalid_request`: its message has both text and data. |
| `conversations.retry-follow-up`, `conversations.request-id-other-url`, `conversations.message-preserved`, `conversations.request-id-other-conversation` | Skipped: they continue from `conversations.follow-up`. |
| `conversations.context-only` | Fails with `invalid_request`: its message has neither. |
| `conversations.data-only` | Its data names no norm, so the message is blocked. In client enforcement the test fails with `message_blocked`. In full enforcement it passes, with the feedback as the reply. |

The validator's other messages are text, which `sharness` allows unless
`SHARNESS_PLAIN_TEXT` is `false`. When it is, in client enforcement
`conversations.start` fails with `message_blocked` and the tests after it
are skipped. In full enforcement the results stay as in the table: each text
message is answered with its feedback.

Each conversation carries the text `Validator test message. Please ignore.`
The validator closes its conversations when it ends and lists any it could
not close. The messages stay in the events: name them in the report.

## Send one message

The validator sends only its own messages. To send one you choose, copy
`test-client.ts` into the folder and install the PAP SDK there:

```sh
npm init -y && npm pkg set type=module && npm install @datalayer/personal-agent-protocol
```

Run the conversation tests first: they give the test agent its User ID at
the PAP Server. Then send a message from the folder that holds `.poppy`,
where the client reads the test agent. `<domain>` is `organization.domain`
in `poppy.json`.

```sh
node test-client.ts <domain> send '{"text": "Hello"}'
```

Once the PAP Server has finished answering, the client prints the
conversation's ID and every message the conversation then holds, one to a
line. A message's `role` is `user` for a client message and `company` for a
reply.

```text
conversation cnv_Kcm7biYum6L9BXHzPuKX6Q
{"role":"user","text":"Hello"}
{"role":"company","text":"Hello. What can I help you with?"}
```

Give the conversation's ID as a last argument to continue it.

A structured message has `data` in place of `text`. This one is a request
under a `booking` norm of the owner's, and the Server Agent answers with an
offer:

```sh
node test-client.ts <domain> send '{"data": {"norm": "booking", "type": "request", "topic": "Roadmap"}}'
```

```text
conversation cnv_psc79PiCDkKVYytX3h6P5g
{"role":"user","data":{"norm":"booking","type":"request","topic":"Roadmap"}}
{"role":"company","data":{"norm":"booking","type":"offer","slots":["2026-11-23T10:00:00Z","2026-11-23T14:00:00Z"],"length":"PT30M"}}
```

When the request is refused, the client prints the HTTP status and the
error code, such as `HTTP 422 message_blocked`, and exits with status 1. In
full enforcement a blocked message is answered, not refused: the client
prints the feedback as the reply.

`node test-client.ts <domain> read <conversation id>` prints a conversation
the same way and sends nothing.

`node test-client.ts <domain> skills` prints each skill the tasks endpoint
lists: a line with its name, then its text. It prints nothing when the PAP
Server lists none.

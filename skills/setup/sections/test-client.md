# Test client

A PAP Server answers only a client whose Session it can verify. The PAP
validator is such a client. It needs Node 22.18 or later and a public HTTPS
address where you can host two files.

1. Clone the
   [Personal Agent Protocol repository](https://github.com/personal-agent-protocol/personal-agent-protocol)
   at the version in the PAP Server's `poppy.json`.
2. Create the test agent:

   ```sh
   node kit/company/validate/index.ts keygen --base-url https://<host>/<path>
   ```

3. Host `.poppy/agent.json` and `.poppy/jwks.json`, unchanged, at that
   address. The PAP Server fetches them from there, so it must be able to
   reach it. Keep `.poppy/private-key.jwk` to yourself.
4. Run the conversation tests against the PAP Server's public address:

   ```sh
   node kit/company/validate/index.ts check https://<public address> --only conversations.
   ```

Run it once before you connect and once after. Connecting must not change
which tests pass.

Each conversation carries the text `Validator test message. Please ignore.`
The validator closes its conversations when it ends and lists any it could
not close. The messages stay in the events: name them in the report.

A PAP Server that admits only approved Client Agents refuses the test agent
with `invalid_session`. Ask the owner to admit its `client_id`, from
`.poppy/config.json`, for the test.

# Run Social Harness

Social Harness is one process, `sharness`, and a PostgreSQL database. Run
both on the platform the owner already uses, beside the PAP Server.

- **`sharness`**: build the `Dockerfile` at the root of the
  [Social Harness repository](https://github.com/chughtapan/social-harness).
  This root image listens on port `4319` and serves `POST /pap/messages`. Set
  `SHARNESS_DATABASE_URL` and a new random `SHARNESS_PAP_API_KEY`. Only the
  proxy and the PAP Server send it requests, so it needs no public address.
- **PostgreSQL**: use the owner's own when they have one, with a database for
  Social Harness alone. `sharness` creates its tables when it starts.

`sharness` is running when a `POST /pap/messages` with no key returns `401`.

## Norms

With no norms of the owner's, `sharness` has only its built-in `message`
norm: it allows every text message and blocks every structured one. Shadow
mode can run that way. Enforcement needs the norms the owner chose. Give
`sharness` a directory of norms, as [Norm files](norms.md#norm-files) says,
in one of two ways:

- Mount the directory into the root image and name it in
  `SHARNESS_DIRECTORY`.
- Build the [skill Dockerfile](../Dockerfile) with the directory as its
  build context. The image holds the directory. It does not set
  `SHARNESS_HOST`, `SHARNESS_PORT` and `SHARNESS_ADAPTERS` as the root image
  does: set them to `0.0.0.0`, `4319` and `pap`.

A norm with a [text rule](norms.md#text-rules) needs the decision provider:
without one, `sharness` blocks each message that includes the rule's field.
Set the
[provider's variables](../../../docs/reference/configuration.mdx#decisionprovidervariables)
with a key the owner gives you, and tell the owner that each message with
such a field is sent to the provider.

Before you deploy a directory, run the root image with `validate-config`
and the directory. It needs no database and no variables. It prints the
norms the directory holds, or what to fix:

```sh
docker run --rm -v <directory>:/server <image> validate-config /server
```

## On one machine

From the root of the Social Harness repository, copy `.env.example` to
`.env` unless `.env` exists, then start both:

```sh
docker compose up -d postgres sharness
```

`sharness` is at `http://localhost:4319`. Add `grafana` to the command for
the Grafana in [Show events in the owner's telemetry system](telemetry.md).
`compose.yaml` gives `sharness` no directory: for the owner's norms, mount
their directory in its `sharness` service and name the mounted path in
`SHARNESS_DIRECTORY`.

## On Railway

The [deployment template](https://railway.com/deploy/Ae6BsT) creates
`sharness`, PostgreSQL and Grafana in the project you choose. Remove the
`grafana` service unless
[Show events in the owner's telemetry system](telemetry.md) calls for it.
Each credential is in its service's **Variables** tab.

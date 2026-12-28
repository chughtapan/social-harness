# Run Social Harness

Social Harness is one process, `sharness`, and a PostgreSQL database. Run
both on the platform the operator already uses, beside the PAP Server.

- **`sharness`**: build the `Dockerfile` at the root of the
  [Social Harness repository](https://github.com/chughtapan/social-harness).
  This root image listens on port `4319` and serves `POST /pap/messages`. Set
  `SHARNESS_DATABASE_URL` and `SHARNESS_PAP_API_KEY`. Generate a random key
  for a new deployment. Keep the existing key when changing modes.
- **PostgreSQL**: use the operator's own when they have one, with a database for
  Social Harness alone. `sharness` creates its tables when it starts.

`sharness` is running when a `POST /pap/messages` with no key returns `401`.

## Norms

Shadow mode can use the built-in `message` norm alone. For the operator’s
norms, supply a [deployment directory](configuration.md#directory).

- Mount the directory into the root image and name it in
  `SHARNESS_DIRECTORY`.
- Build the [skill Dockerfile](../Dockerfile) with the directory as its
  build context. The image holds the directory. It does not set
  `SHARNESS_HOST`, `SHARNESS_PORT` and `SHARNESS_ADAPTERS` as the root image
  does: set them to `0.0.0.0`, `4319` and `pap`.

If a norm uses [text rules](norms.md#text-rules), configure the
[decision provider](../../../docs/reference/configuration.mdx#decisionprovidervariables).

Before you deploy a directory, run the root image with `validate-config`
and the directory. It validates the norms, firewall rules and signatures
without a database or listener. If you override the norm, monitoring or
decision provider configuration, pass those variables with `-e` before
`<image>` as well.

```sh
docker run --rm -v <directory>:/server:ro <image> validate-config /server
```

## On one machine

From the repository root, copy `.env.example` to `.env` if it is missing.
The Compose file passes only the database URL and PAP key to `sharness`.
For custom norms, mount the deployment directory and set `SHARNESS_DIRECTORY`
to its path inside the container. Pass that variable and any other overrides,
such as `SHARNESS_PLAIN_TEXT` and decision provider variables, through the
service’s `environment` in `compose.yaml`. Adding them to `.env` alone has
no effect.

```sh
docker compose up -d postgres sharness
```

`sharness` is at `http://localhost:4319`. Add `grafana` to the command for
the Grafana in [Show events in the operator's telemetry system](telemetry.md).

## On Railway

The [deployment template](https://railway.com/deploy/Ae6BsT) creates
`sharness`, PostgreSQL and Grafana in the project you choose. Remove the
`grafana` service unless
[Show events in the operator's telemetry system](telemetry.md) calls for it.
Each credential is in its service's **Variables** tab.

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

Supply the [deployment directory](configuration.md#directory) with the selected
norms and [monitoring configuration](configuration.md#monitoring).

- Mount the directory into the root image and name it in
  `SHARNESS_DIRECTORY`.
- Build the [skill Dockerfile](../Dockerfile) with the directory as its
  build context. The image holds the directory. It does not set
  `SHARNESS_HOST`, `SHARNESS_PORT` and `SHARNESS_ADAPTERS` as the root image
  does: set them to `0.0.0.0`, `4319` and `pap`.

Use the agreed decision provider for inference and any [text rules](norms.md#text-rules).

Before you deploy a directory, run the root image with `validate-config`
and the directory. It validates the norms, firewall rules and signatures
without a database or listener. If you override the norm, monitoring or
decision provider configuration, pass those variables with `-e` before
`<image>` as well.

```sh
docker run --rm -v <directory>:/server:ro <image> validate-config /server
```

## Managed revisions

First confirm the installed runtime supports the management interface.
For authorized changes run a single harness replica. Set a separate
`SHARNESS_MANAGEMENT_PORT` and a secret `SHARNESS_MANAGEMENT_KEY`.
The listener binds to 127.0.0.1. Run the publishing job in the same
network namespace or use an approved private tunnel. Never expose this
listener to agent traffic. For dashboard status, supply a separate
`SHARNESS_STATUS_KEY` with access only to GET /status.

The first startup seeds revision history from the validated directory.
Subsequent managed starts read the last published snapshot from PostgreSQL.
Confirm access to GET /revision and GET /status with bearer authentication
before [publishing](configuration.md#publish). If management is disabled,
the existing directory startup path remains available. Record unavailable
publication, inference or scheduling as Blocked even when credentials
or authorization are missing.

## On one machine

From the repository root, copy `.env.example` to `.env` if it is missing.
Replace sample secrets. Mount the deployment directory and set `SHARNESS_DIRECTORY`
to its path inside the container. Pass that variable and any other overrides,
including `SHARNESS_INFER_MESSAGE_TYPES`, `SHARNESS_PLAIN_TEXT` and the provider settings, through the
service’s `environment` in `compose.yaml`. Adding them to `.env` alone has
no effect.

```sh
docker compose up -d postgres sharness
```

`sharness` is at `http://localhost:4319`. For the bundled [Grafana](telemetry.md#grafana),
configure its read-only connection before starting the `grafana` service.

## On Railway

The [deployment template](https://railway.com/deploy/Ae6BsT) creates
`sharness`, PostgreSQL and Grafana in the project you choose. Connect the [chosen dashboard](telemetry.md) to this database.
Each credential is in its service's **Variables** tab.

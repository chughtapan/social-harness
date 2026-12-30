# Run Social Harness

Run `sharness`, PostgreSQL and the [operator portal](telemetry.md#operator-portal)
on the platform the operator already uses, beside the PAP Server.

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
Set the [portal credentials](telemetry.md#operator-portal) and generate a
separate alphanumeric `OPERATOR_READER_PASSWORD`. Compose runs
`portal-reader` to grant read access. For a collector, override both
OTLP variables on `sharness` together and forward a copy to the portal.

For custom norms, mount the deployment directory and set `SHARNESS_DIRECTORY`
to its path inside the container. Pass that variable and any other overrides,
such as `SHARNESS_PLAIN_TEXT` and decision provider variables, through the
service’s `environment` in `compose.yaml`. Adding them to `.env` alone has
no effect.

```sh
docker compose up -d postgres sharness portal
```

`sharness` is at `http://localhost:4319`. Open the portal at
`http://localhost:7438`.

## On Railway

Use the [deployment template](../../../deploy/railway-template.json) for
`sharness`, PostgreSQL and the private portal. Once `sharness` starts,
send [reader.sql](../../../deploy/operator/reader.sql) to standard input
of this command inside the PostgreSQL service.

```sh
psql -X -h /var/run/postgresql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -f -
```

Configure [sign-in and access](telemetry.md#operator-portal) in the portal
service’s **Variables**.

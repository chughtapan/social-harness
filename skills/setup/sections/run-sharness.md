# Run Social Harness

Social Harness is one process, `sharness`, and a PostgreSQL database. Run
both on the platform the owner already uses, beside the PAP Server.

- **`sharness`**: build the `Dockerfile` at the root of the
  [Social Harness repository](https://github.com/chughtapan/social-harness).
  The image listens on port `4319` and serves `POST /pap/messages`. Set
  `SHARNESS_DATABASE_URL` and a new random `SHARNESS_PAP_API_KEY`.
- **PostgreSQL**: use the owner's own when they have one, with a database for
  Social Harness alone. `sharness` creates its tables when it starts.

`sharness` is running when a `POST /pap/messages` with no key returns `401`.

## Norms

With no norms of the owner's, `sharness` allows every text message, which is
all shadow mode needs. With enforcement, give it the norms the owner chose,
as [Publishing norms](norms.md#publishing-norms) says. The
[skill Dockerfile](../Dockerfile) builds an image with the directory in it.
With the image above, mount the directory and name it in
`SHARNESS_DIRECTORY`.

Run the image with `validate-config <directory>` before you deploy a
directory: it prints the norms the directory holds, or what to fix.

## On one machine

From the repository root, copy `.env.example` to `.env` unless `.env`
exists, then run `docker compose up -d postgres sharness`. `sharness` is at
`http://localhost:4319`. Add `grafana` to the command for the Grafana in
[Show events in the owner's telemetry system](telemetry.md).

## On Railway

The [deployment template](https://railway.com/deploy/Ae6BsT) creates
`sharness`, PostgreSQL and Grafana in the project you choose. Remove the
`grafana` service unless [Show events in the owner's telemetry system](telemetry.md) calls for it. Each credential is
in its service's **Variables** tab.

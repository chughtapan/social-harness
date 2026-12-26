# Run Social Harness

Social Harness is one process, `sharness`, and a PostgreSQL database. Run
both on the platform the owner already uses, beside what will call them.

- **`sharness`**: build the repository's `Dockerfile`. It listens on port
  `4319` with the `pap` adapter. Set `SHARNESS_DATABASE_URL` and a new random
  `SHARNESS_PAP_API_KEY`. [Configuration](configuration.md) lists the rest.
- **PostgreSQL**: use the owner's own when they have one, with a database for
  Social Harness alone. `sharness` creates its tables when it starts.

Check it: an unauthenticated `POST /pap/messages` returns `401`.

## On one machine

Docker Compose from the repository root runs `sharness`, PostgreSQL and
Grafana. Create `.env` from `.env.example` only if missing, then run
`docker compose up -d`. `docker compose ps` shows the published addresses.
The defaults are `http://localhost:4319` and `http://localhost:3000`.

## On Railway

The [deployment template](https://railway.com/deploy/Ae6BsT) creates the same
three services. Deploy it into the project that holds the owner's services.
Each credential is in its service's **Variables** tab.

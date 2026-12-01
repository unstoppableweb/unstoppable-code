# Operations

Back to [the README](../README.md).

## Services

`compose.yaml` runs these services. All of them read their settings from
`.env`.

| Service         | What it does                                                        |
| --------------- | ------------------------------------------------------------------- |
| `postgres`      | The database, PostgreSQL with pgvector.                             |
| `migrate`       | Applies database migrations and seeds built-in data, then exits.    |
| `web`           | The web server, on http://localhost:3000.                           |
| `scheduler`     | Runs scheduled jobs, such as cleanup and email reminders.           |
| `memory-worker` | Builds memory. Exits and stays stopped without a model gateway key. |
| `device-relay`  | Passes Remote Control traffic between devices, on port 8080.        |

Both ports listen on this computer only (`127.0.0.1`). To reach the server
from other computers, put it behind HTTPS; see
[HTTPS with the tls profile](#https-with-the-tls-profile).

`web` shares the network of `device-relay`, so the server reaches the relay
at `ws://localhost:8080` the same way browsers on this computer do. A
restarted `device-relay` gets a new network, so `web` has to restart with it.
`docker compose restart device-relay` restarts `web` too. If Docker restarted
the relay itself, for example after a crash, `web` stops answering until you
run `docker compose restart web`.

`device-relay` takes only `DEVICE_RELAY_TOKEN_SECRET` from `.env`, so it
never holds the web server's other secrets. To change its memory budget or
connection age, set `DEVICE_RELAY_MEMORY_BUDGET_BYTES` or
`DEVICE_RELAY_MAX_CONNECTION_AGE_SEC` under `device-relay` in a
`compose.override.yaml`.

### One replica of each

- Run one `scheduler`. Its jobs take a database lock, but a second replica
  can still run a job again right after the first one finishes.
- Keep its `stop_grace_period` at 45 seconds or more. The scheduler gives
  running jobs 35 seconds to finish when it stops.
- Run one `web`. Sign-in and other rate limits are kept in memory, so each
  extra replica would multiply them.

### The memory worker

Memory needs a model gateway. Set `MEMORY_AI_GATEWAY_API_KEY` in `.env`, then
run `docker compose up -d memory-worker`. Without the key, the worker prints
one line and exits with status 0, and Compose leaves it stopped.

## Logs and status

```sh
docker compose ps
docker compose logs -f web
```

`migrate` shows `exited (0)` after a successful run. If it fails, `web`,
`scheduler` and `memory-worker` don't start; its logs say why.

## Backups

Back up three things:

- **`.env`.** It holds the password pepper and the encryption key. Without
  them, nobody can sign in with a password and encrypted data is lost.
- **The database:**

  ```sh
  docker compose exec -T postgres pg_dump -U canopy -d canopy --format=custom > canopy.dump
  ```

- **Stored files**, such as uploads, in the `storage` volume:

  ```sh
  docker compose run --rm --no-deps -T --user root -v "$PWD:/backup" scheduler \
    tar -czf /backup/storage.tar.gz -C /var/lib/canopy/storage .
  ```

To restore the database into a new stack, start only `postgres`
(`docker compose up -d postgres`), then run
`docker compose exec -T postgres pg_restore -U canopy -d canopy --clean --if-exists < canopy.dump`.

## Reverse proxies

The server uses the `X-Forwarded-For` header to find each visitor's address
for rate limits. Set `CANOPY_TRUSTED_PROXY_HOPS` in `.env` to match your
proxy:

- `0`, the default, for a proxy that replaces the header with the address it
  saw. Caddy in the `tls` profile does this.
- `1` for a proxy that adds the visitor's address to the header it received.

Keep the `Host` header as the browser sent it. The server answers only the
host name in `BETTER_AUTH_URL` (and `localhost`), so a proxy that rewrites
`Host` gets "Not found".

Remote Control connects to `/v2/connect` on the relay with a WebSocket.
Route that path to port 8080 and everything else to port 3000.

## HTTPS with the tls profile

The `tls` profile runs Caddy, which gets a certificate for your domain
automatically. You need a domain name whose DNS points at this server, with
ports 80 and 443 open to the internet.

1. In `.env`, set:

   ```sh
   CANOPY_DOMAIN=code.example.com
   BETTER_AUTH_URL=https://code.example.com
   DEVICE_RELAY_URL=wss://code.example.com
   ```

   Caddy sends `/v2/connect` to the relay, so Remote Control uses the same
   address as the server.

2. Start the stack with the profile:

   ```sh
   docker compose --profile tls up -d --build
   ```

3. Build the desktop app with `CANOPY_CLOUD_BASE_URL=https://code.example.com`.

The web server reaches `wss://code.example.com` through Caddy inside the
stack, so it works even when the server can't reach its own public address.

## Object storage

By default, stored files go in the `storage` volume. To use an
S3-compatible store instead, set these in `.env`:

```sh
CANOPY_STORAGE_BACKEND=s3
CANOPY_STORAGE_S3_ENDPOINT=https://s3.example.com
CANOPY_STORAGE_S3_BUCKET=canopy
CANOPY_STORAGE_S3_ACCESS_KEY_ID=...
CANOPY_STORAGE_S3_SECRET_ACCESS_KEY=...
CANOPY_STORAGE_S3_FORCE_PATH_STYLE=true
```

Switching backends doesn't copy files that are already stored. See
[the configuration reference](configuration.md) for every storage setting.

### MinIO for testing

The `minio` profile runs MinIO and creates a bucket named `canopy`. Set
`MINIO_ROOT_USER` and `MINIO_ROOT_PASSWORD` in `.env`, use the settings above
with `CANOPY_STORAGE_S3_ENDPOINT=http://minio:9000` and the same user name and
password as the access key, then run:

```sh
docker compose --profile minio up -d
```

MinIO no longer publishes updated community images, so use this profile to
try S3 storage, and use a store you keep up to date for real data.

## Secret files

Instead of putting a secret in `.env`, you can mount it as a file named after
the setting in `/run/secrets`, for example with Compose `secrets:`. A value
in `.env` wins over a file. The create-admin command reads settings from the
environment only, so keep `DATABASE_URL` and `AUTH_PASSWORD_PEPPER` in `.env`
if you use it.

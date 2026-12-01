# Unstoppable Code server

The desktop apps you download from us only connect to our hosted service.
To use a server you run yourself, build the desktop app from source with
your server's address, as described in
[Connect the desktop app](#connect-the-desktop-app).

This folder is the source for the Unstoppable Code web server at one exported
revision. It builds and runs on its own with Docker Compose. The device relay
for Remote Control is built from the `device-relay` folder next to this one.

## What you need

- Docker with Compose 2.17 or later (the `docker compose` command).
- Node.js, to run the setup script. It uses no packages.
- About 8 GB of memory and 15 GB of disk for the first image build.

## Quickstart

Run these from this folder.

1. Create the settings file:

   ```sh
   node scripts/selfhost/setup.mjs
   ```

   This writes `.env` from [`.env.example`](.env.example) and generates its
   secrets: the session secret, the password pepper, the encryption key, the
   relay token secret and the database password. Only your user can read the
   file. Back it up: without it, stored passwords and encrypted data can't be
   used.

2. Open `.env` and check `BETTER_AUTH_URL`, your server's address. It's
   `http://localhost:3000` until you put the server on a network. To send
   email (sign-up codes, invites and password resets), fill in the
   `CANOPY_SMTP_*` settings and `CANOPY_EMAIL_FROM_ADDRESS`. Every setting is
   described in [the configuration reference](guide/configuration.md).

3. Build and start the stack:

   ```sh
   docker compose up -d --build
   ```

   The first build takes a while. The `migrate` service sets up the database
   and exits before the server starts. When `docker compose ps` shows `web`
   as healthy, the server is at http://localhost:3000.

4. Create the first admin. The command asks for a password:

   ```sh
   docker compose exec web node dist/selfhost-create-admin.cjs --email you@example.com
   ```

   To pass the password from a script instead, pipe it in:

   ```sh
   printf '%s' "$ADMIN_PASSWORD" | docker compose exec -T web node dist/selfhost-create-admin.cjs --email you@example.com --password-stdin
   ```

   The command uses the server container's settings. Add `--promote-existing`
   to make an existing account an admin.

Sign-up is closed to the public. Admins invite people from the server's
settings, and invited people sign up with a code sent by email. An admin can
also let a waiting account in from **Admin → Pending accounts**. On a phone,
open the invite link in the browser to create the account, then sign in in
the app.

### Try it with test email

The `dev` profile adds Mailpit, a mail server that keeps every message
instead of sending it:

```sh
node scripts/selfhost/setup.mjs --dev
docker compose --profile dev up -d --build
```

`--dev` points the email settings at Mailpit. Read the messages at
http://localhost:8025. Don't use the `dev` profile for real users.

## Connect the desktop app

Build the desktop app from its source, from the same release as this server.
In the desktop source folder, run:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm run setup:selfhost
CANOPY_CLOUD_BASE_URL=http://localhost:3000 pnpm run build:selfhost
pnpm run start:selfhost
```

Use your server's address in `CANOPY_CLOUD_BASE_URL`. Plain `http` works only
for a server on the same computer. For any other address, use `https` with a
certificate the computer trusts; the `tls` profile sets that up. The desktop
source's own README has the details.

Remote Control uses the device relay at `ws://localhost:8080` by default,
which only works on the server's own computer. To use it from other
computers, follow [HTTPS with the tls profile](guide/operations.md#https-with-the-tls-profile).

## Before you invite others

- The Terms of Service and Privacy Policy pages in this source describe our
  hosted service, not yours. Replace them before other people use your
  server. Their text is in `apps/web/src/components/legal/`.
- Some features need a provider you bring, and some are unavailable. See
  [Features](guide/features.md).
- Read [Operations](guide/operations.md) for backups, HTTPS and limits, and
  [Upgrading](guide/upgrading.md) before you install a newer release.

## Build without Docker

You need the Node.js and pnpm versions in `package.json` (`engines` and
`packageManager`).

```sh
pnpm install --frozen-lockfile
pnpm run typecheck:public
pnpm run build:public
pnpm run test:public
```

`build:public` uses placeholder values for the settings a build reads. They
aren't credentials, and a server started with them refuses to run.
`pnpm run migrate:public` and `pnpm run start:public` apply the migrations
and start the server with the settings in your environment, against a
PostgreSQL database with the pgvector extension.

## What's not here

Hosted-only integrations are left out of this source, and so are the
deployment files, operational runbooks, and the tests that need them.
`PUBLIC_BUILD_SCOPE.json` lists the excluded test scopes.

See `LICENSE` for the license and `THIRD_PARTY_NOTICES.txt` for the
dependencies.

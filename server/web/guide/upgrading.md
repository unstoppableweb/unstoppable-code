# Upgrading

Back to [the README](../README.md).

Releases are tagged `source-web/vX.Y.Z`. Each tag holds this server, the
device relay and the desktop source at one revision. Upgrade the server and
the desktop app to the same release.

## Before you start

- Back up the database, the `storage` volume and `.env`, as described in
  [Operations](operations.md#backups).
- Keep your `.env`. It holds the password pepper and the encryption key; a
  new one would lock every user out and make encrypted data unreadable.
- Read the release notes for settings that changed.

## Upgrade

Run these from this folder.

1. Replace the source with the new release, keeping `.env` in place. For
   example, check out the new tag in your copy of the repository.

2. Add any settings the new release introduced:

   ```sh
   node scripts/selfhost/setup.mjs
   ```

   It keeps every value you already set and adds only new names from
   [`.env.example`](../.env.example), generating new secrets where needed.
   Settings it adds go at the end of `.env`.

3. Rebuild and restart:

   ```sh
   docker compose up -d --build
   ```

   Add the same `--profile` options you normally use. The `migrate` service
   runs first and applies new database migrations; the server starts only
   after it succeeds.

4. Check that `migrate` exited with status 0 and `web` is healthy:

   ```sh
   docker compose ps -a
   ```

5. Rebuild the desktop app from the same release with `build:selfhost`, as
   in [Connect the desktop app](../README.md#connect-the-desktop-app). Its
   data and pairing stay as they were.

Don't run `docker compose down -v`: `-v` deletes the database and stored
files.

## If something goes wrong

If `migrate` fails, the new server doesn't start. Its logs
(`docker compose logs migrate`) say why. To go back, check out the previous
release and run `docker compose up -d --build`. Migrations aren't undone
automatically: if the new release already changed the database, restore the
backup you made first.

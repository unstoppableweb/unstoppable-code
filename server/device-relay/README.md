# Unstoppable Code device relay

This folder is the source for the device relay at one exported revision. The
relay passes end-to-end encrypted frames between paired devices for Remote
Control. It builds on its own: you don't need any other part of this
repository.

To run it with a self-hosted web server, use the Compose stack in
[`../web`](../web/README.md): it builds this folder's `Dockerfile` and starts
the relay beside the server.

## Build

You need the Node.js and pnpm versions in `package.json` (`engines` and
`packageManager`).

```sh
pnpm install --frozen-lockfile
pnpm run typecheck:public
pnpm run build:public
pnpm run test:public
```

See `LICENSE` for the license and `THIRD_PARTY_NOTICES.txt` for the
dependencies.

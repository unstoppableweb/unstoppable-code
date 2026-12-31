# Electron renderer relay

`window.canopyCore.invoke` reaches core operations through the one
`canopy-core:relay` channel, beside the older preload APIs.

- Main checks the tracked WebContents, its main frame and the exact page on every
  call. The renderer never supplies its own identity, grants or surface.
- What each page may call comes from the interface principal rows in
  `runtime-profiles.yaml`. After changing them, run
  `node scripts/core-daemon-census/renderer-relay-allowlist.mjs`; CI checks the
  generated table. Give a page a narrow grant for each write, and leave the generic
  `core.bots.create`, `.update`, `.pins.set` and `.delete` to trusted callers.
- Main-frame navigation, renderer exit and an explicit close end the connection.
  Same-document and subframe navigation do not.
- A renderer capability declaration does not install a handler or grant permission.
- A keyed instruction keeps `same_idempotency_key` recovery across deadlines,
  disconnects and lost replies. The filesystem writes that the host serves without a
  retained outcome (`worker.filesystem.entry.delete`, `.copy`, `.move`,
  `worker.filesystem.file.write` and `.directory.create`) answer every retry as
  `never`, because a replay would act again.

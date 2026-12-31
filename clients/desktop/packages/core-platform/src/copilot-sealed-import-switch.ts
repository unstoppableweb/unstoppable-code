// CAN-4513 P9-S1b: whether core-daemon composes the sealed Copilot import on
// this operating system (q-3 c). One declaration of literal booleans, read by
// `scripts/qualify-copilot-vault-pilot.mjs` from the committed blob. Each OS
// turns on only in its own P9-E PR, with Mike's authorization and a green P9-D
// lane on that OS (docs/planning/2026-11-06-can-4513-copilot-vault-pilot/
// p9-qualification.md). Never an environment variable or runtime flag.
export const COPILOT_SEALED_IMPORT_SWITCH: Readonly<
  Partial<Record<NodeJS.Platform, boolean>>
> = Object.freeze({
  darwin: false,
  win32: false,
  linux: false,
});

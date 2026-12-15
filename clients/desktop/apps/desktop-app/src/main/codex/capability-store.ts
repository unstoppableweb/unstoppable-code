/*
 * Forwarder kept so `main/index.ts` keeps its import path (CAN-9909, agents
 * move PR 5). The capability store moved to
 * `@canopy/desktop-shared/node/agent/providers/codex`; PR 8 deletes this
 * forwarder with index.ts's in-process composition.
 */
export { collectDesktopCodexCapabilityGarbage } from '@canopy/core-runtime/node/agent/providers/codex';

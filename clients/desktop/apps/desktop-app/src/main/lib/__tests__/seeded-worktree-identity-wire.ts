/**
 * The worktree UUID rule as the desktop E2E fixtures derive a seeded row's ID.
 * Fixtures load core-runtime and protocol source only through modules under
 * `src`: one imported directly loads protocol as ESM while `web-core-wire.ts`
 * loads it as CommonJS, and the lane that runs both collects no tests
 * (CAN-6351).
 */
export { deriveWorktreeUuid } from '@canopy/core-runtime/node/w5/worktree-identity';

/**
 * Main's one way to the shared-Bot update logic (CAN-10050), built as
 * `out/main/shared-bot-update-logic.js` and loaded on the first Update
 * check, review or apply, so it stays out of main's bundle and startup runs
 * none of its code.
 *
 * - `check:main-bundle-eviction` refuses a static import of `bot-update.ts`
 *   or `bot-update-apply.ts` in main (MAIN_BUNDLE_FORBIDDEN_INPUTS): a
 *   second copy of `bot-update-apply.ts` would have its own per-Bot Update
 *   queue.
 * - `require` is synchronous, so two calls can't both start a load. A load
 *   that throws fails that call with the load's own error and keeps nothing,
 *   so the next call loads again.
 */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type * as SharedBotUpdateLogic from './shared-bot-update-logic';

export type SharedBotUpdateLogicLoader = () => typeof SharedBotUpdateLogic;

function isSharedBotUpdateLogic(
  value: unknown,
): value is typeof SharedBotUpdateLogic {
  return (
    typeof value === 'object' &&
    value !== null &&
    'createSharedBotUpdateChecker' in value &&
    typeof value.createSharedBotUpdateChecker === 'function' &&
    'applySharedBotUpdate' in value &&
    typeof value.applySharedBotUpdate === 'function'
  );
}

function loadBuiltSharedBotUpdateLogic(): typeof SharedBotUpdateLogic {
  const built: unknown = createRequire(__filename)(
    join(__dirname, 'shared-bot-update-logic'),
  );
  if (!isSharedBotUpdateLogic(built)) {
    throw new Error('The shared Bot update file is missing its functions.');
  }
  return built;
}

/** `load()` on the first call that succeeds, then the same module. */
export function lazySharedBotUpdateLogic(
  load: SharedBotUpdateLogicLoader = loadBuiltSharedBotUpdateLogic,
): SharedBotUpdateLogicLoader {
  let loaded: typeof SharedBotUpdateLogic | null = null;
  return () => (loaded ??= load());
}

export const sharedBotUpdateLogic = lazySharedBotUpdateLogic();

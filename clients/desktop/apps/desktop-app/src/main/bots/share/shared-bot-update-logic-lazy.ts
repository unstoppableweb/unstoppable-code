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

export function lazySharedBotUpdateLogic(
  load: SharedBotUpdateLogicLoader = loadBuiltSharedBotUpdateLogic,
): SharedBotUpdateLogicLoader {
  let loaded: typeof SharedBotUpdateLogic | null = null;
  return () => (loaded ??= load());
}

export const sharedBotUpdateLogic = lazySharedBotUpdateLogic();

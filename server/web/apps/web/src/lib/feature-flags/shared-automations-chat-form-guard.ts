import { serverOnlyVariation } from './server';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

const FLAG = SERVER_ONLY_FEATURE_FLAGS.sharedAutomationsChatFormGuard;

export const SHARED_AUTOMATIONS_CHAT_FORM_GUARD_FLAG_KEY = FLAG.key;

export async function isSharedAutomationsChatFormGuardEnabled(): Promise<boolean> {
  try {
    return await serverOnlyVariation(FLAG.key, {
      kind: 'user',
      key: FLAG.key,
      anonymous: true,
    });
  } catch {
    return false;
  }
}

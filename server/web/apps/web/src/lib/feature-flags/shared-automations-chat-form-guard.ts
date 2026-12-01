import { serverOnlyVariation } from './server';
import { SERVER_ONLY_FEATURE_FLAGS } from './server-only';

const FLAG = SERVER_ONLY_FEATURE_FLAGS.sharedAutomationsChatFormGuard;

export const SHARED_AUTOMATIONS_CHAT_FORM_GUARD_FLAG_KEY = FLAG.key;

/**
 * Whether the server refuses shared and curated automation writes in the chat
 * form a desktop that shares workflows would share as a workflow (CAN-6455).
 * One environment-wide switch, evaluated with a stable anonymous context, so
 * a rollout targets this context key rather than a user. Off in both
 * LaunchDarkly modes, so only a served `true` turns it on; a failed
 * evaluation is off, which keeps today's behavior.
 */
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

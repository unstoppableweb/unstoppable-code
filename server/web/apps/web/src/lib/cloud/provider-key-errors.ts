import { composerRefusalNotice } from '@canopy/ui-app/composer-recovery';

/**
 * The own-key refusals (CAN-7502) a person fixes in Settings › Cloud chats ›
 * API keys. They are never a credits refusal: they keep their own message,
 * and the chat's error card offers the settings page instead of a purchase.
 */
const PROVIDER_KEY_SETTINGS_CODES: ReadonlySet<string> = new Set([
  'provider_key_missing',
  'provider_key_rejected',
  'provider_billing',
  'provider_key_model_not_offered',
]);

/**
 * Where a person adds, replaces or removes their own keys: the API keys
 * section of Cloud chats, which holds what Model providers did.
 */
export const MODEL_PROVIDERS_SETTINGS_PATH = '/account/cloud-chats#api-keys';

/** The action that opens it, on a key error's card. */
export const OPEN_MODEL_PROVIDERS_LABEL = 'Open API key settings';

/**
 * The server's key-refusal sentences are a small fixed set per provider;
 * the bound only guards against an unexpected stream of distinct messages.
 */
const MAX_SETTINGS_MESSAGES = 64;
const settingsMessages = new Set<string>();

/**
 * Records a refusal read from a server answer, so whichever surface shows its
 * message can tell it is a key error. Keyed by message, since the chat's
 * error card carries only its text: the server's sentence, and the
 * composer's "Your message wasn't sent: …" form of it.
 */
export function noteProviderKeyRefusal(code: unknown, message: unknown): void {
  if (
    typeof code === 'string' &&
    typeof message === 'string' &&
    PROVIDER_KEY_SETTINGS_CODES.has(code)
  ) {
    for (const form of [message, composerRefusalNotice(message)]) {
      // Re-adding moves a sentence to the newest end; the oldest goes first.
      settingsMessages.delete(form);
      settingsMessages.add(form);
    }
    for (const oldest of settingsMessages) {
      if (settingsMessages.size <= MAX_SETTINGS_MESSAGES) break;
      settingsMessages.delete(oldest);
    }
  }
}

/** The message came from a key refusal that Model providers settings fixes. */
export function isProviderKeySettingsMessage(message: string): boolean {
  return settingsMessages.has(message);
}

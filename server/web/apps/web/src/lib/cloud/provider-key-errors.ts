import { composerRefusalNotice } from '@canopy/ui-app/composer-recovery';

const PROVIDER_KEY_SETTINGS_CODES: ReadonlySet<string> = new Set([
  'provider_key_missing',
  'provider_key_rejected',
  'provider_billing',
  'provider_key_model_not_offered',
]);

export const MODEL_PROVIDERS_SETTINGS_PATH = '/account/cloud-chats#api-keys';

export const OPEN_MODEL_PROVIDERS_LABEL = 'Open API key settings';

const MAX_SETTINGS_MESSAGES = 64;
const settingsMessages = new Set<string>();

export function noteProviderKeyRefusal(code: unknown, message: unknown): void {
  if (
    typeof code === 'string' &&
    typeof message === 'string' &&
    PROVIDER_KEY_SETTINGS_CODES.has(code)
  ) {
    for (const form of [message, composerRefusalNotice(message)]) {
      settingsMessages.delete(form);
      settingsMessages.add(form);
    }
    for (const oldest of settingsMessages) {
      if (settingsMessages.size <= MAX_SETTINGS_MESSAGES) break;
      settingsMessages.delete(oldest);
    }
  }
}

export function isProviderKeySettingsMessage(message: string): boolean {
  return settingsMessages.has(message);
}

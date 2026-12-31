import {
  isOllamaSupportedOnPlatform,
  isVoiceDictationPlatform,
} from '@canopy/desktop-shared/platform-capabilities';
import type {
  LegacySettingsSection,
  SettingsSection,
} from '@canopy/desktop-shared/types';

/**
 * Resolve the requested settings section to a section that is valid for the
 * current platform.
 *
 * Older deep links or persisted state may request `'dictation'` on Windows or
 * Linux. The settings overlay must downgrade those requests to the default
 * `'canopy'` section so the renderer never tries to mount the dictation tab on
 * a platform that does not support voice input.
 *
 * Older deep links may also request the legacy `'pipeline-advisor'` section
 * (renamed to `'app-advisor'`). Those requests transparently resolve to the
 * new key so external openers do not break.
 *
 * On desktop platforms where Ollama is unsupported (per the shared
 * `isOllamaSupportedOnPlatform()` predicate), a requested or persisted
 * `'ollama'` section opens Providers (`'account'`), which shows no Ollama
 * card there. `'claude'` always opens Providers through its alias: the
 * Claude card is there whatever Claude-only rows the platform shows.
 *
 * `'remote-access'` downgrades to `'canopy'` while remote access is
 * unavailable in this window, matching its hidden nav entry.
 *
 * `'dictation'` opens Voice, which holds the Dictation rows (CAN-8467).
 *
 * With hosted account settings available, `'notifications'` has no rail row
 * and no local page: the overlay opens hosted Notifications instead, and the
 * local section underneath resolves to `'canopy'`.
 */
export function resolveSettingsSection(
  requested: SettingsSection | LegacySettingsSection | undefined,
  platform: NodeJS.Platform,
  options: {
    claudeSettingsAvailable?: boolean;
    remoteAccessEnabled?: boolean;
    hostedSettingsAvailable?: boolean;
  } = {},
): SettingsSection {
  const migrated = migrateLegacySettingsSection(requested);
  // Dictation lives on the Voice tab (CAN-8467).
  if (migrated === 'dictation' && isVoiceDictationPlatform(platform)) {
    return 'voice';
  }
  if (migrated === 'dictation' && !isVoiceDictationPlatform(platform)) {
    return 'canopy';
  }
  if (migrated === 'ollama' && !isOllamaSupportedOnPlatform()) {
    return 'account';
  }
  if (migrated === 'remote-access' && options.remoteAccessEnabled === false) {
    return 'canopy';
  }
  if (
    migrated === 'notifications' &&
    options.hostedSettingsAvailable === true
  ) {
    return 'canopy';
  }
  return migrated ?? 'canopy';
}

function migrateLegacySettingsSection(
  requested: SettingsSection | LegacySettingsSection | undefined,
): SettingsSection | undefined {
  if (requested === 'pipeline-advisor') {
    return 'app-advisor';
  }
  return requested;
}

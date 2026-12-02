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
 * The `'code-graph'` section downgrades to `'canopy'` while the Code Graph
 * feature flag is off, matching its hidden nav entry. `'remote-access'` does
 * the same while remote access is unavailable in this window.
 *
 * `'voice'` opens Shortcuts while voice features are off; `'dictation'`
 * opens Voice while they are on (CAN-8467).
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
    codeGraphEnabled?: boolean;
    remoteAccessEnabled?: boolean;
    hostedSettingsAvailable?: boolean;
    voiceEnabled?: boolean;
  } = {},
): SettingsSection {
  const migrated = migrateLegacySettingsSection(requested);
  // With voice features on, Dictation lives on the Voice tab (CAN-8467);
  // off, the Voice tab is gone and its requests open Shortcuts, which then
  // holds Dictation again.
  if (migrated === 'voice' && options.voiceEnabled !== true) {
    return 'shortcuts';
  }
  if (
    migrated === 'dictation' &&
    options.voiceEnabled === true &&
    isVoiceDictationPlatform(platform)
  ) {
    return 'voice';
  }
  if (migrated === 'dictation' && !isVoiceDictationPlatform(platform)) {
    return 'canopy';
  }
  if (migrated === 'ollama' && !isOllamaSupportedOnPlatform()) {
    return 'account';
  }
  if (migrated === 'code-graph' && options.codeGraphEnabled === false) {
    return 'canopy';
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

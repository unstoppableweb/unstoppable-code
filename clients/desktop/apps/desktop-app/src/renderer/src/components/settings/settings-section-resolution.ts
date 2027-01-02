import {
  isOllamaSupportedOnPlatform,
  isVoiceDictationPlatform,
} from '@canopy/desktop-shared/platform-capabilities';
import type {
  LegacySettingsSection,
  SettingsSection,
} from '@canopy/desktop-shared/types';

export function resolveSettingsSection(
  requested: SettingsSection | LegacySettingsSection | undefined,
  platform: NodeJS.Platform,
  options: {
    claudeSettingsAvailable?: boolean;
    remoteAccessEnabled?: boolean;
    hostedSettingsAvailable?: boolean;
    jiraEnabled?: boolean;
  } = {},
): SettingsSection {
  const migrated = migrateLegacySettingsSection(requested);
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
  if (migrated === 'jira' && options.jiraEnabled !== true) {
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

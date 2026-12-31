import { TERMINAL_SETTINGS_PREFERENCE_KEYS } from '@canopy/protocol/canopy-core/core';
import type { PreferencesData } from '@canopy/protocol/preferences';

export function normalizeTerminalSettingsRevision(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : 0;
}

type TerminalSettingsFields = Pick<
  PreferencesData,
  | (typeof TERMINAL_SETTINGS_PREFERENCE_KEYS)[number]
  | 'terminalSettingsRevision'
>;

export function nextTerminalSettingsRevision(
  existing: TerminalSettingsFields,
  next: TerminalSettingsFields,
): number {
  const changed = TERMINAL_SETTINGS_PREFERENCE_KEYS.some(
    (key) => JSON.stringify(existing[key]) !== JSON.stringify(next[key]),
  );
  return changed
    ? existing.terminalSettingsRevision + 1
    : existing.terminalSettingsRevision;
}

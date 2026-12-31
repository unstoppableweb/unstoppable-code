import { stableStringify } from '../../../lib/stable-stringify';
import {
  CONFIG_DOCUMENT_DAEMON_OWNED_KEYS,
  CONFIG_DOCUMENT_DROPPED_KEYS,
  CONFIG_DOCUMENT_REFUSED_KEYS,
} from './document';

export type PreferenceSaveRefusedKey =
  (typeof CONFIG_DOCUMENT_REFUSED_KEYS)[number];

export type PreferenceSaveRulesResult<P extends object> =
  | {
      readonly patch: Partial<P>;
      readonly dropped: readonly string[];
    }
  | {
      readonly refused: PreferenceSaveRefusedKey;
    };

export const TERMINAL_SETTINGS_PREFERENCE_KEYS = [
  'disabledTerminalShellProfileIds',
  'terminalPresets',
] as const;

export const GLOBAL_PLUGIN_DEFAULTS_PREFERENCE_KEY = 'globalPluginSelections';

const hasKey = (patch: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(patch, key);

export function isLegacyTerminalSettingsSave(preferences: object): boolean {
  const keys = Object.keys(preferences);
  return (
    keys.length === TERMINAL_SETTINGS_PREFERENCE_KEYS.length &&
    TERMINAL_SETTINGS_PREFERENCE_KEYS.every((key) => hasKey(preferences, key))
  );
}

export function applyTerminalSettingsSaveRule(
  preferences: object,
  patch: object,
): void {
  Reflect.deleteProperty(patch, 'terminalSettingsRevision');
  if (isLegacyTerminalSettingsSave(preferences)) return;
  for (const key of TERMINAL_SETTINGS_PREFERENCE_KEYS)
    Reflect.deleteProperty(patch, key);
}

export function isGlobalPluginDefaultsSave(preferences: object): boolean {
  const keys = Object.keys(preferences);
  return keys.length === 1 && keys[0] === GLOBAL_PLUGIN_DEFAULTS_PREFERENCE_KEY;
}

export function applyGlobalPluginDefaultsSaveRule(
  preferences: object,
  patch: object,
): void {
  if (isGlobalPluginDefaultsSave(preferences)) return;
  Reflect.deleteProperty(patch, GLOBAL_PLUGIN_DEFAULTS_PREFERENCE_KEY);
}

function isOneKeyBooleanIntent(patch: object, key: string): boolean {
  return (
    Object.keys(patch).length === 1 &&
    typeof Reflect.get(patch, key) === 'boolean'
  );
}

export function applyPreferenceSaveRules<P extends object>(
  patch: P,
): PreferenceSaveRulesResult<P> {
  const refused = CONFIG_DOCUMENT_REFUSED_KEYS.find((key) =>
    hasKey(patch, key),
  );
  if (refused !== undefined) return { refused };
  const next: Partial<P> = { ...patch };
  for (const key of CONFIG_DOCUMENT_DROPPED_KEYS)
    Reflect.deleteProperty(next, key);
  if (!isOneKeyBooleanIntent(patch, 'googleSubscriptionDisconnected'))
    Reflect.deleteProperty(next, 'googleSubscriptionDisconnected');
  if (!isOneKeyBooleanIntent(patch, 'repeatTaskAutomationSuggestionsEnabled'))
    Reflect.deleteProperty(next, 'repeatTaskAutomationSuggestionsEnabled');
  applyTerminalSettingsSaveRule(patch, next);
  applyGlobalPluginDefaultsSaveRule(patch, next);
  return {
    patch: next,
    dropped: Object.keys(patch).filter((key) => !hasKey(next, key)),
  };
}

export type PreferenceWriteAdmission = 'open' | 'owner';

export function classifyPreferenceWrite(
  patch: object,
): PreferenceWriteAdmission {
  const result = applyPreferenceSaveRules(patch);
  return 'refused' in result || result.dropped.length > 0 ? 'owner' : 'open';
}

export function mergeUsageDataPatch<U extends object>(
  stored: U,
  patch: Partial<U>,
): U {
  return { ...stored, ...patch };
}

export type ConfigDocumentDaemonOwnedKey =
  (typeof CONFIG_DOCUMENT_DAEMON_OWNED_KEYS)[number];

const DAEMON_OWNED_READS: Record<
  ConfigDocumentDaemonOwnedKey,
  (value: unknown) => unknown
> = {
  cursorEnabled: (value) => value === true,
  copilotVaultSelection: (value) => value,
};

export function changedDaemonOwnedPreferenceKey(
  patch: object,
  stored: object,
): ConfigDocumentDaemonOwnedKey | undefined {
  return CONFIG_DOCUMENT_DAEMON_OWNED_KEYS.find((key) => {
    if (!hasKey(patch, key)) return false;
    const read = DAEMON_OWNED_READS[key];
    return (
      stableStringify(read(Reflect.get(patch, key))) !==
      stableStringify(read(Reflect.get(stored, key)))
    );
  });
}

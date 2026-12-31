import type { PreferencesCodec } from '../codec';
import {
  normalizeGitHubStarPromptRecord,
  normalizePlanModeHintRecord,
} from '@canopy/protocol/onboarding';
import { DEFAULT_DOMAIN_PREFERENCES } from './defaults';
import { normalizeDomainPreferences } from './normalize-preferences';
import type { DomainPreferencesData } from '../domain-preferences';
import { mergePreferenceUpdate } from './merge-preference-update';

export function inspectPreferencesPayload(
  payload: Record<string, unknown>,
): string | null {
  if (
    payload.githubStarPrompt !== undefined &&
    normalizeGitHubStarPromptRecord(payload.githubStarPrompt) === undefined
  ) {
    return 'GitHub star prompt preferences contain an invalid or unsupported record.';
  }
  if (
    payload.planModeHint !== undefined &&
    normalizePlanModeHintRecord(payload.planModeHint) === undefined
  ) {
    return 'Plan mode hint preferences contain an invalid or unsupported record.';
  }
  return null;
}
export const DESKTOP_PREFERENCES_CODEC: PreferencesCodec<DomainPreferencesData> =
  {
    defaults: DEFAULT_DOMAIN_PREFERENCES,
    normalize: (payload, view) => normalizeDomainPreferences(payload, view),
    project: (value) => normalizeDomainPreferences(value),
    inspect: inspectPreferencesPayload,
    merge: (existing, patch, context) =>
      mergePreferenceUpdate(existing, patch, context),
  };

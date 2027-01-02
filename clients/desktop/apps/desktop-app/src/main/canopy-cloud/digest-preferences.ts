import type {
  CloudDigestPreferences,
  CloudDigestPreferencesState,
} from '@canopy/desktop-shared/types';
import {
  DEFAULT_DIGEST_PREFERENCES,
  parseDigestPreferences,
} from '@canopy/protocol/digests';
import { BRAND } from '@canopy/brand/current';
import { CanopyCloudClientError, requestCanopyCloudJson } from './client';

const DIGEST_PREFERENCES_PATH = `/api/v1/${BRAND.web.apiNamespace}/account/digest-preferences`;

const DEFAULT_PREFERENCES: CloudDigestPreferences = Object.freeze({
  ...DEFAULT_DIGEST_PREFERENCES,
});

const UNAVAILABLE: CloudDigestPreferencesState = Object.freeze({
  available: false,
  resolved: true,
  preferences: DEFAULT_PREFERENCES,
});

const UNRESOLVED: CloudDigestPreferencesState = Object.freeze({
  available: true,
  resolved: false,
  preferences: DEFAULT_PREFERENCES,
});

function parsePreferences(value: unknown): CloudDigestPreferences | null {
  return parseDigestPreferences(value);
}

function stateForError(error: unknown): CloudDigestPreferencesState {
  if (error instanceof CanopyCloudClientError) {
    if (
      error.code === 'cloud-not-configured' ||
      error.code === 'missing-api-key' ||
      error.status === 404 ||
      error.status === 401 ||
      error.status === 403
    ) {
      return UNAVAILABLE;
    }
  }
  return UNRESOLVED;
}

export async function loadCloudDigestPreferences(): Promise<CloudDigestPreferencesState> {
  try {
    const parsed = parsePreferences(
      await requestCanopyCloudJson<unknown>(DIGEST_PREFERENCES_PATH),
    );
    return parsed
      ? { available: true, resolved: true, preferences: parsed }
      : UNRESOLVED;
  } catch (error) {
    return stateForError(error);
  }
}

export async function saveCloudDigestPreferences(
  preferences: CloudDigestPreferences,
): Promise<CloudDigestPreferencesState> {
  try {
    const parsed = parsePreferences(
      await requestCanopyCloudJson<unknown>(DIGEST_PREFERENCES_PATH, {
        method: 'PATCH',
        body: JSON.stringify(preferences),
      }),
    );
    return parsed
      ? { available: true, resolved: true, preferences: parsed }
      : UNRESOLVED;
  } catch (error) {
    return stateForError(error);
  }
}

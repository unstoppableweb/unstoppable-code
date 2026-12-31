import {
  parseAccountNotificationPreferences,
  parseArtifactShareEmailPreference,
  type ArtifactShareEmailPreference,
  type ArtifactShareEmailPreferenceState,
  type InstallUpdateEmailPreference,
} from '@canopy/protocol/account-notifications';
import { backendApiUrl } from '@/lib/backend-api/base';
import { safeFetch } from '@/lib/remote-control/safe-fetch';

export const ACCOUNT_NOTIFICATION_PREFERENCES_PATH =
  '/account/notification-preferences';

async function readPreference(
  response: Response,
): Promise<InstallUpdateEmailPreference> {
  if (!response.ok) {
    throw new Error(
      `Notification preferences request failed with status ${response.status}`,
    );
  }
  const parsed = parseAccountNotificationPreferences(
    JSON.parse(await response.text()),
  );
  if (parsed === null) {
    throw new Error('Notification preferences response was malformed');
  }
  return { enabled: parsed.installUpdateEmailsEnabled };
}

export async function loadInstallUpdateEmailPreference(
  fetchImpl: typeof fetch = safeFetch,
): Promise<InstallUpdateEmailPreference> {
  const response = await fetchImpl(
    backendApiUrl(ACCOUNT_NOTIFICATION_PREFERENCES_PATH),
    {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
    },
  );
  return readPreference(response);
}

export async function saveInstallUpdateEmailPreference(
  preference: InstallUpdateEmailPreference,
  fetchImpl: typeof fetch = safeFetch,
): Promise<InstallUpdateEmailPreference> {
  const response = await fetchImpl(
    backendApiUrl(ACCOUNT_NOTIFICATION_PREFERENCES_PATH),
    {
      method: 'PATCH',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ installUpdateEmailsEnabled: preference.enabled }),
    },
  );
  return readPreference(response);
}

export const ARTIFACT_SHARE_EMAIL_PREFERENCE_PATH = `${ACCOUNT_NOTIFICATION_PREFERENCES_PATH}/artifact-share-emails`;

async function readArtifactShareEmailPreference(
  response: Response,
): Promise<ArtifactShareEmailPreference> {
  if (!response.ok) {
    throw new Error(
      `Artifact share email preference request failed with status ${response.status}`,
    );
  }
  const parsed = parseArtifactShareEmailPreference(
    JSON.parse(await response.text()),
  );
  if (parsed === null) {
    throw new Error('Artifact share email preference response was malformed');
  }
  return parsed;
}

export async function loadArtifactShareEmailPreference(
  fetchImpl: typeof fetch = safeFetch,
): Promise<ArtifactShareEmailPreferenceState> {
  const response = await fetchImpl(
    backendApiUrl(ARTIFACT_SHARE_EMAIL_PREFERENCE_PATH),
    {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
    },
  );
  if (response.status === 404) return { available: false };
  const preference = await readArtifactShareEmailPreference(response);
  return { available: true, enabled: preference.enabled };
}

export async function saveArtifactShareEmailPreference(
  preference: ArtifactShareEmailPreference,
  fetchImpl: typeof fetch = safeFetch,
): Promise<ArtifactShareEmailPreference> {
  const response = await fetchImpl(
    backendApiUrl(ARTIFACT_SHARE_EMAIL_PREFERENCE_PATH),
    {
      method: 'PATCH',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: preference.enabled }),
    },
  );
  return readArtifactShareEmailPreference(response);
}

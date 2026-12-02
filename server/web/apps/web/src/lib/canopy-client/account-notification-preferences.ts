import {
  parseAccountNotificationPreferences,
  parseArtifactShareEmailPreference,
  type ArtifactShareEmailPreference,
  type ArtifactShareEmailPreferenceState,
  type InstallUpdateEmailPreference,
} from '@canopy/protocol/account-notifications';
import { backendApiUrl } from '@/lib/backend-api/base';
import { safeFetch } from '@/lib/remote-control/safe-fetch';

/**
 * Session-authenticated transport for the "Updates to things I've installed"
 * email preference (CAN-2334). Every web `CanopyClient` adapter delegates
 * `account.installUpdateEmails.*` here, because the preference belongs to the
 * signed-in account rather than to a paired desktop or cloud workspace.
 */
/** The session route, as a path after the backend `/api` base. */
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
  // Parsed from text so the body is a plain object of this realm, which the
  // strict protocol parser requires.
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

/** Partial PATCH, so the push preference keeps its value. */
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

/**
 * The "Artifacts shared with me" email preference (CAN-8390), served by its
 * own session resource so the combined response above keeps two fields.
 */
export const ARTIFACT_SHARE_EMAIL_PREFERENCE_PATH = `${ACCOUNT_NOTIFICATION_PREFERENCES_PATH}/artifact-share-emails`;

async function readArtifactShareEmailPreference(
  response: Response,
): Promise<ArtifactShareEmailPreference> {
  if (!response.ok) {
    throw new Error(
      `Artifact share email preference request failed with status ${response.status}`,
    );
  }
  // Parsed from text so the body is a plain object of this realm, which the
  // strict protocol parser requires.
  const parsed = parseArtifactShareEmailPreference(
    JSON.parse(await response.text()),
  );
  if (parsed === null) {
    throw new Error('Artifact share email preference response was malformed');
  }
  return parsed;
}

/**
 * A 404 means the setting does not exist for this account: shared artifacts
 * are off for it, or the deployment predates the route. Every other failure
 * rejects, so the row shows a locked state instead of a default.
 */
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

/** Rejects on every failure, a 404 included. */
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

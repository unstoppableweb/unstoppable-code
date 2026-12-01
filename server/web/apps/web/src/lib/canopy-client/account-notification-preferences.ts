import {
  parseAccountNotificationPreferences,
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

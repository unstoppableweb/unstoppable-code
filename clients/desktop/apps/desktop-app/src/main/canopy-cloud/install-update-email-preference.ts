import {
  parseAccountNotificationPreferences,
  type AccountNotificationPreferences,
  type AccountNotificationPreferencesPatch,
  type InstallUpdateEmailPreference,
} from '@canopy/protocol/account-notifications';
import { CanopyCloudClientError, requestCanopyCloudJson } from './client';

const NOTIFICATION_PREFERENCES_PATH =
  '/api/v1/account/notification-preferences';

export type InstallUpdateEmailPreferenceFailure = 'unavailable' | 'unresolved';

export class InstallUpdateEmailPreferenceError extends Error {
  readonly reason: InstallUpdateEmailPreferenceFailure;

  constructor(reason: InstallUpdateEmailPreferenceFailure) {
    super(
      reason === 'unavailable'
        ? 'Install update emails are unavailable for this account.'
        : 'Could not load the install update email preference.',
    );
    this.name = 'InstallUpdateEmailPreferenceError';
    this.reason = reason;
  }
}

function errorFor(error: unknown): InstallUpdateEmailPreferenceError {
  if (error instanceof InstallUpdateEmailPreferenceError) return error;
  if (error instanceof CanopyCloudClientError) {
    if (
      error.code === 'cloud-not-configured' ||
      error.code === 'missing-api-key' ||
      error.status === 404 ||
      error.status === 401 ||
      error.status === 403
    ) {
      return new InstallUpdateEmailPreferenceError('unavailable');
    }
  }
  return new InstallUpdateEmailPreferenceError('unresolved');
}

function toPreference(value: unknown): InstallUpdateEmailPreference {
  const parsed: AccountNotificationPreferences | null =
    parseAccountNotificationPreferences(value);
  if (parsed === null) {
    throw new InstallUpdateEmailPreferenceError('unresolved');
  }
  return { enabled: parsed.installUpdateEmailsEnabled };
}

export async function loadInstallUpdateEmailPreference(): Promise<InstallUpdateEmailPreference> {
  try {
    return toPreference(
      await requestCanopyCloudJson<unknown>(NOTIFICATION_PREFERENCES_PATH),
    );
  } catch (error) {
    throw errorFor(error);
  }
}

export async function saveInstallUpdateEmailPreference(
  preference: InstallUpdateEmailPreference,
): Promise<InstallUpdateEmailPreference> {
  const patch: AccountNotificationPreferencesPatch = {
    installUpdateEmailsEnabled: preference.enabled,
  };
  try {
    return toPreference(
      await requestCanopyCloudJson<unknown>(NOTIFICATION_PREFERENCES_PATH, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),
    );
  } catch (error) {
    throw errorFor(error);
  }
}

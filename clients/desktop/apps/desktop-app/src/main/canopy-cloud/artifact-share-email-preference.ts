import {
  parseArtifactShareEmailPreference,
  type ArtifactShareEmailPreference,
  type ArtifactShareEmailPreferenceState,
} from '@canopy/protocol/account-notifications';
import { CanopyCloudClientError, requestCanopyCloudJson } from './client';

/**
 * Its own resource, not a field of `/api/v1/account/notification-preferences`:
 * shipped desktops parse that response strictly. The route answers 404 where
 * shared artifacts is off for the account, as a server without it does.
 */
const ARTIFACT_SHARE_EMAILS_PATH =
  '/api/v1/account/notification-preferences/artifact-share-emails';

/**
 * Why the preference could not be read or written.
 *
 * - `unavailable`: the setting does not exist for this account (no cloud
 *   account or a local-only build, a guest, a credential the server refuses,
 *   shared artifacts off, or a server that predates the route).
 * - `unresolved`: something went wrong (offline, 5xx, 429, a malformed body).
 *
 * Either way the caller has no real value and must not persist a default.
 */
export type ArtifactShareEmailPreferenceFailure = 'unavailable' | 'unresolved';

export class ArtifactShareEmailPreferenceError extends Error {
  readonly reason: ArtifactShareEmailPreferenceFailure;

  constructor(reason: ArtifactShareEmailPreferenceFailure) {
    super(
      reason === 'unavailable'
        ? 'Artifact share emails are unavailable for this account.'
        : 'Could not load the artifact share email preference.',
    );
    this.name = 'ArtifactShareEmailPreferenceError';
    this.reason = reason;
  }
}

/**
 * Same classification as `install-update-email-preference.ts`: no account at
 * all (raised before any request, a local-only build included), a 404, and
 * 401/403 mean the setting is unavailable. Every other failure is transient.
 */
function errorFor(error: unknown): ArtifactShareEmailPreferenceError {
  if (error instanceof ArtifactShareEmailPreferenceError) return error;
  if (error instanceof CanopyCloudClientError) {
    if (
      error.code === 'cloud-not-configured' ||
      error.code === 'missing-api-key' ||
      error.status === 404 ||
      error.status === 401 ||
      error.status === 403
    ) {
      return new ArtifactShareEmailPreferenceError('unavailable');
    }
  }
  return new ArtifactShareEmailPreferenceError('unresolved');
}

/** A partial or renamed body is an error, never a default. */
function toPreference(value: unknown): ArtifactShareEmailPreference {
  const parsed = parseArtifactShareEmailPreference(value);
  if (parsed === null) {
    throw new ArtifactShareEmailPreferenceError('unresolved');
  }
  return parsed;
}

/**
 * Read the connected account's "Artifacts shared with me" email preference.
 * Uncached, because the user can change it from the web at any time. Answers
 * `{ available: false }` when the setting does not exist for this account,
 * and rejects with {@link ArtifactShareEmailPreferenceError} on any other
 * failure.
 */
export async function loadArtifactShareEmailPreference(): Promise<ArtifactShareEmailPreferenceState> {
  try {
    const { enabled } = toPreference(
      await requestCanopyCloudJson<unknown>(ARTIFACT_SHARE_EMAILS_PATH),
    );
    return { available: true, enabled };
  } catch (error) {
    const failure = errorFor(error);
    if (failure.reason === 'unavailable') return { available: false };
    throw failure;
  }
}

/**
 * Write the preference and adopt the value the server returns. Rejects with
 * {@link ArtifactShareEmailPreferenceError} on every failure, `unavailable`
 * included.
 */
export async function saveArtifactShareEmailPreference(
  preference: ArtifactShareEmailPreference,
): Promise<ArtifactShareEmailPreference> {
  const body: ArtifactShareEmailPreference = { enabled: preference.enabled };
  try {
    return toPreference(
      await requestCanopyCloudJson<unknown>(ARTIFACT_SHARE_EMAILS_PATH, {
        method: 'PATCH',
        body: JSON.stringify(body),
      }),
    );
  } catch (error) {
    throw errorFor(error);
  }
}

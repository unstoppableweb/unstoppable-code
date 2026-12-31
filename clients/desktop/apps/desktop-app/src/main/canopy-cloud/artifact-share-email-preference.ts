import {
  parseArtifactShareEmailPreference,
  type ArtifactShareEmailPreference,
  type ArtifactShareEmailPreferenceState,
} from '@canopy/protocol/account-notifications';
import { CanopyCloudClientError, requestCanopyCloudJson } from './client';

const ARTIFACT_SHARE_EMAILS_PATH =
  '/api/v1/account/notification-preferences/artifact-share-emails';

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

function toPreference(value: unknown): ArtifactShareEmailPreference {
  const parsed = parseArtifactShareEmailPreference(value);
  if (parsed === null) {
    throw new ArtifactShareEmailPreferenceError('unresolved');
  }
  return parsed;
}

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

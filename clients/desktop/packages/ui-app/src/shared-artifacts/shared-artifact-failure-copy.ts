import { isSharedArtifactsClientError } from '@canopy/app-core';
import type { SharedArtifactAnyKind } from '@canopy/protocol/shared-artifacts';
import {
  LIVE_ARTIFACT_REFUSAL_COPY,
  SHARED_ARTIFACT_COPY,
  SHARED_ARTIFACT_SITE_REFUSAL_COPY,
} from './shared-artifact-copy';

export function sharedArtifactFailureNeedsReload(error: unknown): boolean {
  if (!isSharedArtifactsClientError(error)) return false;
  return (
    error.kind === 'not_found' ||
    error.code === 'core.sharedArtifact.takenDown' ||
    error.code === 'core.sharedArtifact.publicSharingDisabled'
  );
}

export function isSharedArtifactPublicLinkRefusal(error: unknown): boolean {
  return (
    isSharedArtifactsClientError(error) &&
    error.code === 'core.sharedArtifact.publicSharingDisabled'
  );
}

export function sharedArtifactPublishFailureCopy(
  error: unknown,
  fallback: string,
  kind?: SharedArtifactAnyKind,
): string {
  if (!isSharedArtifactsClientError(error)) return fallback;
  if (error.live !== undefined) return LIVE_ARTIFACT_REFUSAL_COPY[error.live];
  if (
    error.code === 'core.sharedArtifact.unsupportedContent' &&
    error.detail !== undefined
  )
    return SHARED_ARTIFACT_SITE_REFUSAL_COPY[error.detail](error.page ?? null);
  switch (error.code) {
    case 'core.sharedArtifact.quotaExceeded':
      return SHARED_ARTIFACT_COPY.quotaExceeded;
    case 'core.sharedArtifact.takenDown':
      return SHARED_ARTIFACT_COPY.takenDownFailure;
    case 'core.sharedArtifact.publicSharingDisabled':
      return SHARED_ARTIFACT_COPY.publicSharingDisabled;
    case 'core.sharedArtifact.tooLarge':
      return kind === 'site'
        ? SHARED_ARTIFACT_COPY.siteTooLarge
        : SHARED_ARTIFACT_COPY.tooLarge;
    case 'core.sharedArtifact.unsupportedContent':
      return SHARED_ARTIFACT_COPY.unsupportedContent;
    case 'core.sharedArtifact.publicationDisabled':
      return SHARED_ARTIFACT_COPY.publicationDisabled;
    case 'core.sharedArtifact.uploadNotReady':
      return SHARED_ARTIFACT_COPY.uploadNotReady;
    case undefined:
      break;
    default:
      return fallback;
  }
  switch (error.kind) {
    case 'resource_exhausted':
      return SHARED_ARTIFACT_COPY.tooManyUploads;
    case 'conflict':
      return SHARED_ARTIFACT_COPY.sourceChanged;
    case 'capability_unavailable':
      return SHARED_ARTIFACT_COPY.sharingUnavailable;
    case 'unauthenticated':
      return SHARED_ARTIFACT_COPY.signedOut;
    case 'unavailable':
      return SHARED_ARTIFACT_COPY.offline;
    default:
      return fallback;
  }
}

export function sharedArtifactSourceChanged(error: unknown): boolean {
  return (
    isSharedArtifactsClientError(error) &&
    error.kind === 'conflict' &&
    error.code === undefined
  );
}

export function sharedArtifactTakedownFailureCopy(
  error: unknown,
  fallback: string,
): string {
  if (!isSharedArtifactsClientError(error)) return fallback;
  switch (error.kind) {
    case 'permission_denied':
      return SHARED_ARTIFACT_COPY.takedownNotAllowed;
    case 'resource_exhausted':
      return SHARED_ARTIFACT_COPY.takedownRateLimited;
    case 'unauthenticated':
      return SHARED_ARTIFACT_COPY.takedownSignedOut;
    case 'unavailable':
    case 'deadline_exceeded':
      return SHARED_ARTIFACT_COPY.offline;
    case 'capability_unavailable':
      return SHARED_ARTIFACT_COPY.sharingUnavailable;
    default:
      return fallback;
  }
}

export function sharedArtifactRenameFailureCopy(error: unknown): string {
  if (!isSharedArtifactsClientError(error))
    return SHARED_ARTIFACT_COPY.renameFailed;
  if (error.code === 'core.sharedArtifact.takenDown')
    return SHARED_ARTIFACT_COPY.renameTakenDown;
  switch (error.kind) {
    case 'not_found':
    case 'permission_denied':
      return SHARED_ARTIFACT_COPY.renameNotAllowed;
    case 'unauthenticated':
      return SHARED_ARTIFACT_COPY.renameSignedOut;
    case 'capability_unavailable':
      return SHARED_ARTIFACT_COPY.renameUnavailable;
    case 'unavailable':
    case 'deadline_exceeded':
      return SHARED_ARTIFACT_COPY.offline;
    default:
      return SHARED_ARTIFACT_COPY.renameFailed;
  }
}

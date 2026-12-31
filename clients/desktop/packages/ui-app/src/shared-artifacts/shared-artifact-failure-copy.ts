import { isSharedArtifactsClientError } from '@canopy/app-core';
import type { SharedArtifactKind } from '@canopy/protocol/shared-artifacts';
import {
  SHARED_ARTIFACT_COPY,
  SHARED_ARTIFACT_SITE_REFUSAL_COPY,
} from './shared-artifact-copy';

/** Whether a mutation failure means the loaded DTO is stale. */
export function sharedArtifactFailureNeedsReload(error: unknown): boolean {
  if (!isSharedArtifactsClientError(error)) return false;
  return (
    error.kind === 'not_found' ||
    error.code === 'core.sharedArtifact.takenDown' ||
    error.code === 'core.sharedArtifact.publicSharingDisabled'
  );
}

/**
 * Whether a public link was refused because its owner (or the global links
 * switch) disallows public links. On a draft nothing was created (CAN-8225),
 * so it reads as {@link SHARED_ARTIFACT_COPY.draftPublicSharingDisabled}
 * and there is nothing to reload.
 */
export function isSharedArtifactPublicLinkRefusal(error: unknown): boolean {
  return (
    isSharedArtifactsClientError(error) &&
    error.code === 'core.sharedArtifact.publicSharingDisabled'
  );
}

/**
 * The copy for a failed share, create or update (CAN-8018). Every typed
 * refusal the desktop publish flow answers has its own sentence; anything
 * else reads as `fallback`. Never server text. A site refusal (CAN-8079)
 * reads from its local detail and names the failing page; `kind` is the
 * artifact or draft kind, so an oversized site says why sites grow.
 */
export function sharedArtifactPublishFailureCopy(
  error: unknown,
  fallback: string,
  kind?: SharedArtifactKind,
): string {
  if (!isSharedArtifactsClientError(error)) return fallback;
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
    // With no code: the 20 open uploads limit (P15).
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

/** Whether the publish flow refused a retry because the source changed. */
export function sharedArtifactSourceChanged(error: unknown): boolean {
  return (
    isSharedArtifactsClientError(error) &&
    error.kind === 'conflict' &&
    error.code === undefined
  );
}

/**
 * The copy for a failed takedown or restore (CAN-8018): lost permission, a
 * rate limit, a dead session or no connection each say so; anything else
 * reads as `fallback`. Never server text.
 */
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

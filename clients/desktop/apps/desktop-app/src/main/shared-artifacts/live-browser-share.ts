import type {
  CanopyErrorKind,
  LiveArtifact,
  LiveArtifactServingStatus,
  LiveArtifactShareOutcome,
  LiveArtifactShareRefusal,
  SHARED_ARTIFACT_ERROR_CODES,
  SharedArtifactAudienceInput,
} from '@canopy/protocol/canopy-core';
import type { LiveArtifactSource } from '@canopy/protocol/shared-artifacts';
import type {
  SharedArtifactLiveIpcRefusal,
  SharedArtifactLiveServing,
} from '@canopy/desktop-shared/types';

export interface LiveArtifactBrowserShareFailure {
  readonly kind: CanopyErrorKind;
  readonly code?: (typeof SHARED_ARTIFACT_ERROR_CODES)[keyof typeof SHARED_ARTIFACT_ERROR_CODES];
  readonly live?: SharedArtifactLiveIpcRefusal;
}

export function liveArtifactBrowserShareFailure(
  reason: LiveArtifactShareRefusal,
): LiveArtifactBrowserShareFailure {
  switch (reason) {
    case 'disabled':
      return { kind: 'failed_precondition', live: 'disabled' };
    case 'tooMany':
      return { kind: 'resource_exhausted', live: 'tooMany' };
    case 'notListening':
      return { kind: 'failed_precondition', live: 'notListening' };
    case 'appListener':
      return { kind: 'permission_denied', live: 'appListener' };
    case 'ownershipUnavailable':
      return { kind: 'unavailable', live: 'ownershipUnavailable' };
    case 'portInUse':
      return { kind: 'already_exists', live: 'portInUse' };
    case 'publicSharingDisabled':
      return {
        kind: 'failed_precondition',
        code: 'core.sharedArtifact.publicSharingDisabled',
      };
    case 'publicationDisabled':
      return {
        kind: 'failed_precondition',
        code: 'core.sharedArtifact.publicationDisabled',
      };
    case 'takenDown':
      return {
        kind: 'failed_precondition',
        code: 'core.sharedArtifact.takenDown',
      };
    case 'notFound':
      return { kind: 'not_found' };
    case 'audienceRequired':
      return { kind: 'invalid_argument' };
    case 'audienceUnavailable':
    case 'notInWorkspace':
    case 'sharedByPerson':
      return { kind: 'permission_denied' };
    case 'unavailable':
      return { kind: 'unavailable' };
  }
}

export interface LiveArtifactBrowserShareInput {
  readonly source: LiveArtifactSource;
  readonly title: string;
  readonly audience?: SharedArtifactAudienceInput;
  readonly public?: boolean;
  readonly artifactId?: string;
  readonly idempotencyKey: string;
}

export type LiveArtifactBrowserShare = (
  input: Omit<LiveArtifactBrowserShareInput, 'source'> & {
    readonly mode: 'person';
    readonly workspace: LiveArtifactSource['workspace'];
    readonly port: number;
  },
) => Promise<LiveArtifactShareOutcome>;

export async function shareLiveArtifactFromBrowser(
  share: LiveArtifactBrowserShare,
  input: LiveArtifactBrowserShareInput,
): Promise<
  | { readonly ok: true; readonly artifact: LiveArtifact }
  | { readonly ok: false; readonly failure: LiveArtifactBrowserShareFailure }
> {
  const outcome = await share({
    mode: 'person',
    workspace: input.source.workspace,
    port: input.source.port,
    title: input.title,
    ...(input.audience === undefined ? {} : { audience: input.audience }),
    ...(input.public === undefined ? {} : { public: input.public }),
    ...(input.artifactId === undefined ? {} : { artifactId: input.artifactId }),
    idempotencyKey: input.idempotencyKey,
  });
  return outcome.status === 'refused'
    ? { ok: false, failure: liveArtifactBrowserShareFailure(outcome.reason) }
    : { ok: true, artifact: outcome.artifact };
}

export function liveArtifactServingRows(
  served: readonly LiveArtifactServingStatus[],
): SharedArtifactLiveServing[] {
  return served.map((entry) => ({
    artifactId: entry.artifactId,
    port: entry.port,
    connected: entry.connected,
    offlineReason: entry.offlineReason,
    lastConnectedAt: entry.lastConnectedAt,
  }));
}

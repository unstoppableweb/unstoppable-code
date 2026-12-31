import type {
  AnySharedArtifact,
  AnySharedArtifactListResult,
  CanopyErrorKind,
  LiveArtifact,
  LiveArtifactViewerCodeResult,
  SHARED_ARTIFACT_ERROR_CODES,
  SharedArtifact,
  SharedArtifactAudienceInput,
  SharedArtifactGetResult,
  SharedArtifactListParams,
  SharedArtifactListResult,
  SharedArtifactPeople,
  SharedArtifactPeopleAddResult,
  SharedArtifactPeopleRemoveResult,
  SharedArtifactTakedownParams,
} from '@canopy/protocol/canopy-core';
import type {
  LiveArtifactOfflineReason,
  LiveArtifactSource,
  LiveArtifactWorkspace,
  SharedArtifactPosterMediaType,
  SharedArtifactReportReason,
  SharedArtifactSiteRefusalReason,
  SharedArtifactSource,
  SharedArtifactSourceLookup,
} from '@canopy/protocol/shared-artifacts';

export type SharedArtifactErrorCode =
  (typeof SHARED_ARTIFACT_ERROR_CODES)[keyof typeof SHARED_ARTIFACT_ERROR_CODES];

export interface SharedArtifactContent {
  readonly bytes: Uint8Array;
  readonly mediaType: string | null;
}

export interface SharedArtifactPosterImage {
  readonly bytes: Uint8Array;
  readonly mediaType: SharedArtifactPosterMediaType;
}

export type { SharedArtifactSource, SharedArtifactSourceLookup };

export type LiveArtifactRefusal =
  | 'disabled'
  | 'tooMany'
  | 'notConnected'
  | 'notListening'
  | 'appListener'
  | 'portInUse'
  | 'ownershipUnavailable';

export type LiveArtifactHandoff = LiveArtifactViewerCodeResult['handoff'];

export interface LiveArtifactServing {
  readonly artifactId: string;
  readonly port: number;
  readonly connected: boolean;
  readonly offlineReason?: LiveArtifactOfflineReason | null;
  readonly lastConnectedAt?: string | null;
}

export interface SharedArtifactPeopleClient {
  list(artifactId: string): Promise<SharedArtifactPeople>;
  add(input: {
    readonly artifactId: string;
    readonly emails: readonly string[];
  }): Promise<SharedArtifactPeopleAddResult>;
  remove(input: {
    readonly artifactId: string;
    readonly personId: string;
  }): Promise<SharedArtifactPeopleRemoveResult>;
}

export interface LiveArtifactsClient {
  get(artifactId: string): Promise<AnySharedArtifact>;
  list(params: SharedArtifactListParams): Promise<AnySharedArtifactListResult>;
  updateAudience(input: {
    readonly artifactId: string;
    readonly audience: SharedArtifactAudienceInput;
    readonly idempotencyKey: string;
  }): Promise<AnySharedArtifact>;
  setPublic(input: {
    readonly artifactId: string;
    readonly public: boolean;
    readonly idempotencyKey: string;
  }): Promise<AnySharedArtifact>;
  takedown(input: {
    readonly artifactId: string;
    readonly action: SharedArtifactTakedownAction;
    readonly idempotencyKey: string;
  }): Promise<AnySharedArtifact>;
  viewerCode?(artifactId: string): Promise<LiveArtifactHandoff>;
  share?(input: {
    readonly source: LiveArtifactSource;
    readonly title: string;
    readonly audience?: SharedArtifactAudienceInput;
    readonly public?: boolean;
    readonly artifactId?: string;
    readonly idempotencyKey: string;
  }): Promise<LiveArtifact>;
  servedIn?(
    workspace: LiveArtifactWorkspace,
  ): Promise<readonly LiveArtifactServing[]>;
}

export type SharedArtifactTakedownAction =
  SharedArtifactTakedownParams['action'];

export interface SharedArtifactsClient {
  get(artifactId: string): Promise<SharedArtifactGetResult>;
  list(params: SharedArtifactListParams): Promise<SharedArtifactListResult>;
  updateAudience(input: {
    readonly artifactId: string;
    readonly audience: SharedArtifactAudienceInput;
    readonly idempotencyKey: string;
  }): Promise<SharedArtifact>;
  setPublic(input: {
    readonly artifactId: string;
    readonly public: boolean;
    readonly idempotencyKey: string;
  }): Promise<SharedArtifact>;
  rename(input: {
    readonly artifactId: string;
    readonly title: string;
    readonly idempotencyKey: string;
  }): Promise<AnySharedArtifact>;
  unshare(input: {
    readonly artifactId: string;
    readonly idempotencyKey: string;
  }): Promise<{ readonly unshared: boolean }>;
  report(input: {
    readonly artifactId: string;
    readonly reason: SharedArtifactReportReason;
    readonly detail?: string;
    readonly idempotencyKey: string;
  }): Promise<void>;
  readContent(
    artifactId: string,
    signal: AbortSignal,
  ): Promise<SharedArtifactContent>;
  takedown(input: {
    readonly artifactId: string;
    readonly action: SharedArtifactTakedownAction;
    readonly idempotencyKey: string;
  }): Promise<SharedArtifact>;
  create?(input: {
    readonly source: SharedArtifactSource;
    readonly title: string;
    readonly audience: SharedArtifactAudienceInput;
    readonly public?: boolean;
    readonly idempotencyKey: string;
  }): Promise<SharedArtifact>;
  revise?(input: {
    readonly artifactId: string;
    readonly source: SharedArtifactSource;
    readonly idempotencyKey: string;
  }): Promise<SharedArtifact>;
  findBySource?(source: SharedArtifactSource): Promise<SharedArtifact | null>;
  findSource?(artifactId: string): Promise<SharedArtifactSourceLookup>;
  pageTitle?(source: SharedArtifactSource): Promise<string | null>;
  readPoster?(
    artifactId: string,
    signal: AbortSignal,
  ): Promise<SharedArtifactPosterImage>;
  readonly live?: LiveArtifactsClient;
  readonly people?: SharedArtifactPeopleClient;
}

export class SharedArtifactsClientError extends Error {
  public readonly kind: CanopyErrorKind;
  public readonly code: SharedArtifactErrorCode | undefined;
  public readonly detail: SharedArtifactSiteRefusalReason | undefined;
  public readonly page: string | undefined;
  public readonly live: LiveArtifactRefusal | undefined;

  public constructor(input: {
    readonly kind: CanopyErrorKind;
    readonly code?: SharedArtifactErrorCode;
    readonly detail?: SharedArtifactSiteRefusalReason;
    readonly page?: string;
    readonly live?: LiveArtifactRefusal;
  }) {
    super(
      input.code
        ? `Shared artifact request failed (${input.kind}, ${input.code}).`
        : `Shared artifact request failed (${input.kind}).`,
    );
    this.name = 'SharedArtifactsClientError';
    this.kind = input.kind;
    this.code = input.code;
    this.detail = input.detail;
    this.page = input.page;
    this.live = input.live;
  }
}

export function isSharedArtifactsClientError(
  error: unknown,
): error is SharedArtifactsClientError {
  return error instanceof SharedArtifactsClientError;
}

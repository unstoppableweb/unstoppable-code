import type {
  CanopyErrorKind,
  SHARED_ARTIFACT_ERROR_CODES,
  SharedArtifact,
  SharedArtifactAudienceInput,
  SharedArtifactGetResult,
  SharedArtifactListParams,
  SharedArtifactListResult,
  SharedArtifactTakedownParams,
} from '@canopy/protocol/canopy-core';
import type {
  SharedArtifactPosterMediaType,
  SharedArtifactReportReason,
  SharedArtifactSiteRefusalReason,
  SharedArtifactSource,
  SharedArtifactSourceLookup,
} from '@canopy/protocol/shared-artifacts';

/** A `core.sharedArtifact.*` error code, written in full. */
export type SharedArtifactErrorCode =
  (typeof SHARED_ARTIFACT_ERROR_CODES)[keyof typeof SHARED_ARTIFACT_ERROR_CODES];

/**
 * The bytes of an artifact's latest revision, read through
 * `sharedArtifactContentPath(id)`. `mediaType` is the response header's value
 * as received, or `null` when the host got none: the adapter doesn't know the
 * artifact's kind, so shared code validates it against the DTO and falls back
 * to `artifact.mediaType`.
 */
export interface SharedArtifactContent {
  readonly bytes: Uint8Array;
  readonly mediaType: string | null;
}

/** A revision's poster image (CAN-8231), as read for a gallery tile. */
export interface SharedArtifactPosterImage {
  readonly bytes: Uint8Array;
  readonly mediaType: SharedArtifactPosterMediaType;
}

/** The publish source locator (CAN-8018); defined with the protocol constants. */
export type { SharedArtifactSource, SharedArtifactSourceLookup };

/** The takedown or restore an org manager or platform admin applies. */
export type SharedArtifactTakedownAction =
  SharedArtifactTakedownParams['action'];

/**
 * Shared artifacts (CAN-8017, docs/shared-artifacts.md): read, share and
 * report static content a desktop user published. Present only when the host
 * reports `capabilities.sharedArtifacts`; absent reads as
 * `capability_unavailable`. Not part of `QueryMap` or `CommandMap`, so nothing
 * here is tunneled over Remote Control.
 *
 * Keyed calls take the idempotency key the UI minted when the user committed
 * the action; a retry of the same input reuses it.
 *
 * Failures reject with `SharedArtifactsClientError`, carrying the protocol
 * error kind and, when present, the `core.sharedArtifact.*` code. A reply
 * that fails schema validation rejects as `unavailable`. The error's message
 * is never server text, so it is safe to log but not meant as copy.
 *
 * Creation (CAN-8018) is optional: a host that reports
 * `capabilities.sharedArtifacts.create` provides `create`, `revise` and
 * `findBySource`, and shared UI reads a missing member as
 * `capability_unavailable`. Each of `create` and `revise` is one host-owned
 * action that reads the source, stages, uploads and commits, so the bytes and
 * the stage and commit steps never cross into shared code. Grant-based
 * republish and grants are CAN-8019.
 */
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
  /** Deletes the artifact and its link for everyone. */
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
  /**
   * Streams the latest revision's bytes and refuses a body over
   * `MAX_SHARED_ARTIFACT_BYTES`, with or without a `Content-Length`.
   * Aborting `signal` rejects with kind `cancelled`.
   */
  readContent(
    artifactId: string,
    signal: AbortSignal,
  ): Promise<SharedArtifactContent>;
  /**
   * Takes an artifact down or restores it. The server authorizes every call
   * against the caller's platform role and the governing organization's
   * Owners and Admins; show it only when `permissions.canTakedown`.
   */
  takedown(input: {
    readonly artifactId: string;
    readonly action: SharedArtifactTakedownAction;
    readonly idempotencyKey: string;
  }): Promise<SharedArtifact>;
  /**
   * Publishes `source` as a new artifact. A retry of the same input reuses
   * `idempotencyKey` and never creates a second artifact. Rejects with code
   * `core.sharedArtifact.unsupportedContent` or `core.sharedArtifact.tooLarge`
   * before any network call when the source can't be published, and with
   * kind `conflict` (no code) when the source changed since the key's first
   * attempt: the caller mints a new key and tries again.
   */
  create?(input: {
    readonly source: SharedArtifactSource;
    readonly title: string;
    readonly audience: SharedArtifactAudienceInput;
    /**
     * Creates the artifact with its public link on, in the same commit
     * (CAN-8225). Rejects with code `core.sharedArtifact.publicSharingDisabled`,
     * creating nothing, when `audience`'s owner disallows public links.
     */
    readonly public?: boolean;
    readonly idempotencyKey: string;
  }): Promise<SharedArtifact>;
  /** Publishes `source`'s current content as a new revision of `artifactId`. */
  revise?(input: {
    readonly artifactId: string;
    readonly source: SharedArtifactSource;
    readonly idempotencyKey: string;
  }): Promise<SharedArtifact>;
  /**
   * The artifact this host last published from `source`, for the current
   * account. Resolves `null` only when there is no usable entry (none, not
   * found, no longer editable, or another kind); rejects on any other failure
   * so the caller never falls through to creating a duplicate.
   */
  findBySource?(source: SharedArtifactSource): Promise<SharedArtifact | null>;
  /**
   * The source this host last published `artifactId` from, for the current
   * account (CAN-8227): the reverse of `findBySource`, so the Artifacts
   * gallery's "Update from file or folder" can publish it again. With no
   * usable entry it resolves `source: null` and a reason (CAN-8323):
   * `chatVisual` when the artifact was only shared from chat visuals here,
   * otherwise `notFound`.
   */
  findSource?(artifactId: string): Promise<SharedArtifactSourceLookup>;
  /**
   * The `<title>` of the page `source` shares (CAN-8219): an HTML file, or
   * a site folder's `index.html`, trimmed with whitespace collapsed. Null
   * for other kinds and pages without one; the caller then keeps the file
   * or folder name. A new artifact defaults to it; a revision keeps its
   * title.
   */
  pageTitle?(source: SharedArtifactSource): Promise<string | null>;
  /**
   * The latest revision's poster (CAN-8231) under the content's
   * authorization, for a tile whose `latestRevision.poster` is set. Refuses
   * a body over `MAX_SHARED_ARTIFACT_POSTER_BYTES` or of another media type.
   * A host without it, or any failure, leaves the tile's placeholder.
   * Aborting `signal` rejects with kind `cancelled`.
   */
  readPoster?(
    artifactId: string,
    signal: AbortSignal,
  ): Promise<SharedArtifactPosterImage>;
}

/** The typed failure every `SharedArtifactsClient` method rejects with. */
export class SharedArtifactsClientError extends Error {
  public readonly kind: CanopyErrorKind;
  public readonly code: SharedArtifactErrorCode | undefined;
  /**
   * Why a folder couldn't be published as a site (CAN-8079): a local detail
   * beside `core.sharedArtifact.unsupportedContent`, never server text.
   */
  public readonly detail: SharedArtifactSiteRefusalReason | undefined;
  /** The site-relative path of the page that failed, when one did. */
  public readonly page: string | undefined;

  public constructor(input: {
    readonly kind: CanopyErrorKind;
    readonly code?: SharedArtifactErrorCode;
    readonly detail?: SharedArtifactSiteRefusalReason;
    readonly page?: string;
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
  }
}

export function isSharedArtifactsClientError(
  error: unknown,
): error is SharedArtifactsClientError {
  return error instanceof SharedArtifactsClientError;
}

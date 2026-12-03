/**
 * Shared artifacts (CAN-8015, docs/shared-artifacts.md): static content a
 * desktop user publishes and shares with a team, an organization or the
 * public, viewed on the web at `/share/artifacts/<id>`.
 *
 * Dependency-free (no Zod, Node or network) so renderer, main and web import
 * the same constants. The `core.sharedArtifact.*` schemas live in
 * `canopy-core/core/sharedArtifact/operations.ts` and import from here.
 *
 * Quota accounting: an owner's usage is the sum of plaintext `byteLength` over
 * the retained revisions of every artifact it governs. A team-owned artifact
 * counts against the team's organization; a `private` artifact counts against
 * its owner's personal quota. Open uploads do not count. A write is checked
 * against usage after its own retirement of the oldest revision, so replacing
 * a revision at the retention cap is charged only the difference. `stage`
 * checks quota as an early refusal; `commit`, `republish` and
 * `updateAudience` enforce it in their transaction. `updateAudience` changes
 * the owner, so it moves the artifact's whole usage to the new owner's quota.
 */
import type { ShareScope } from '../sharing';
import { SHARED_ARTIFACT_SITE_MEDIA_TYPE } from './site';

export * from './site';

export const SHARED_ARTIFACT_KINDS = [
  'html',
  'markdown',
  'image',
  'pdf',
  'site',
] as const;
export type SharedArtifactKind = (typeof SHARED_ARTIFACT_KINDS)[number];

/**
 * The accepted media types per kind: bare, lower-case types without
 * parameters. Text kinds are UTF-8 by definition.
 */
export const SHARED_ARTIFACT_MEDIA_TYPES = {
  html: ['text/html'],
  markdown: ['text/markdown'],
  image: [
    'image/png',
    'image/jpeg',
    'image/gif',
    'image/webp',
    'image/svg+xml',
  ],
  pdf: ['application/pdf'],
  /** A bundle of prepared pages (CAN-8079); see `./site`. */
  site: [SHARED_ARTIFACT_SITE_MEDIA_TYPE],
} as const satisfies Readonly<
  Record<SharedArtifactKind, readonly [string, ...string[]]>
>;
export type SharedArtifactMediaType =
  (typeof SHARED_ARTIFACT_MEDIA_TYPES)[SharedArtifactKind][number];

/** Every accepted media type, across kinds. */
export const SHARED_ARTIFACT_ALL_MEDIA_TYPES = [
  ...SHARED_ARTIFACT_MEDIA_TYPES.html,
  ...SHARED_ARTIFACT_MEDIA_TYPES.markdown,
  ...SHARED_ARTIFACT_MEDIA_TYPES.image,
  ...SHARED_ARTIFACT_MEDIA_TYPES.pdf,
  ...SHARED_ARTIFACT_MEDIA_TYPES.site,
] as const;

/**
 * Exact, case-sensitive match on the bare lower-case type. A value with
 * parameters (`text/html; charset=utf-8`) is refused; callers normalize
 * before staging.
 */
export function isSharedArtifactMediaTypeForKind(
  kind: SharedArtifactKind,
  mediaType: string,
): boolean {
  const accepted: readonly string[] = SHARED_ARTIFACT_MEDIA_TYPES[kind];
  return accepted.includes(mediaType);
}

/**
 * The artifact kind each publishable file extension maps to (CAN-8018). The
 * desktop's Share as artifact control and main's preparation both read it;
 * main also checks that the content agrees.
 */
export const SHARED_ARTIFACT_FILE_EXTENSION_KINDS: Readonly<
  Record<string, SharedArtifactKind>
> = {
  '.html': 'html',
  '.htm': 'html',
  '.md': 'markdown',
  '.markdown': 'markdown',
  '.png': 'image',
  '.jpg': 'image',
  '.jpeg': 'image',
  '.gif': 'image',
  '.webp': 'image',
  '.svg': 'image',
  '.pdf': 'pdf',
};

/** The artifact kind a file name maps to, or undefined when unsupported. */
export function sharedArtifactKindForFileName(
  name: string,
): SharedArtifactKind | undefined {
  const base = name.slice(
    Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1,
  );
  const dot = base.lastIndexOf('.');
  // A dotfile with no other dot (`.md`) has no extension, as `extname` reads it.
  if (dot <= 0) return undefined;
  const extension = base.slice(dot).toLowerCase();
  return Object.prototype.hasOwnProperty.call(
    SHARED_ARTIFACT_FILE_EXTENSION_KINDS,
    extension,
  )
    ? SHARED_ARTIFACT_FILE_EXTENSION_KINDS[extension]
    : undefined;
}

/** 8 MiB of plaintext per revision. */
export const MAX_SHARED_ARTIFACT_BYTES = 8 * 1024 * 1024;
/** The latest 20 revisions are retained; older ones are retired. */
export const MAX_SHARED_ARTIFACT_RETAINED_REVISIONS = 20;
/** Quota per organization (team-owned artifacts count against it). */
export const SHARED_ARTIFACT_ORGANIZATION_QUOTA_BYTES = 1024 * 1024 * 1024;
/** Quota per personal account (`private` artifacts). */
export const SHARED_ARTIFACT_PERSONAL_QUOTA_BYTES = 100 * 1024 * 1024;
export const MAX_SHARED_ARTIFACT_TITLE_LENGTH = 256;
export const SHARED_ARTIFACT_LIST_DEFAULT_LIMIT = 20;
export const SHARED_ARTIFACT_LIST_MAX_LIMIT = 50;
/** Report detail limit; also the takedown note limit. */
export const MAX_SHARED_ARTIFACT_REPORT_DETAIL_LENGTH = 1000;
export const MAX_SHARED_ARTIFACT_AUTOMATION_ID_LENGTH = 128;
export const MAX_SHARED_ARTIFACT_AUTOMATION_LABEL_LENGTH = 256;

/**
 * A revision's poster (CAN-8231): a small still image desktop captures at
 * publish time for gallery tiles. It is a sidecar of the revision, stored
 * and encrypted like the content and counted toward quota, but outside the
 * 8 MiB content limit. Only these image types, at most this many bytes, and
 * no side longer than the dimension bound (checked on upload, so a tile
 * never decodes a huge image).
 */
export const SHARED_ARTIFACT_POSTER_MEDIA_TYPES = [
  'image/png',
  'image/webp',
] as const;
export type SharedArtifactPosterMediaType =
  (typeof SHARED_ARTIFACT_POSTER_MEDIA_TYPES)[number];
export const MAX_SHARED_ARTIFACT_POSTER_BYTES = 512 * 1024;
export const MAX_SHARED_ARTIFACT_POSTER_DIMENSION = 1280;

/**
 * Why desktop main refused the automation editor's artifact grant for a
 * workflow's authorship (CAN-8019, CAN-8014): an agent last wrote it, or its
 * authorship markers can't be read. Main answers them as
 * `artifactRepublishFailure.code`; shared UI maps each to its own copy.
 */
export const SHARED_ARTIFACT_AUTO_UPDATE_FAILURE_CODES = {
  workflowAgentWritten: 'workflowAgentWritten',
  workflowAuthorshipUnreadable: 'workflowAuthorshipUnreadable',
} as const;
export type SharedArtifactAutoUpdateFailureCode =
  (typeof SHARED_ARTIFACT_AUTO_UPDATE_FAILURE_CODES)[keyof typeof SHARED_ARTIFACT_AUTO_UPDATE_FAILURE_CODES];

/** A newer save superseded the editor's pending publishing request. */
export const SHARED_ARTIFACT_PUBLISH_REQUEST_SUPERSEDED =
  'publishingRequestSuperseded';

/**
 * Site guidance for agents (CAN-8079, replacing CAN-8019's single-file rule),
 * written once for every agent-facing description that needs it: ShowVisual,
 * the `sharing.open_dialog` artifact target and `shared_artifact.republish`.
 * Keep it short: ShowVisual's description is in every chat's tool list.
 */
export const SHARED_ARTIFACT_SITE_GUIDANCE =
  "To share a site, build one self-contained HTML file, or a folder with index.html and other .html pages linked by relative paths (up to 50 pages, 8 MiB in total once published). Publishing inlines relative images, stylesheets and scripts into each page; relative files can't be fetched at runtime and scripts can't import them. Once shared, a page may also load https images, fonts, scripts and requests; in chat they stay blocked.";

/**
 * The stored audience: exactly the server share scopes. Public is a flag over
 * an artifact with any of these owners, not a scope.
 */
export type SharedArtifactShareScope = ShareScope;
export const SHARED_ARTIFACT_SHARE_SCOPES = [
  'private',
  'team',
  'organization',
] as const satisfies readonly SharedArtifactShareScope[];
// Fails to compile if ShareScope gains a value this list lacks.
type MissingShareScope = Exclude<
  SharedArtifactShareScope,
  (typeof SHARED_ARTIFACT_SHARE_SCOPES)[number]
>;
const SHARE_SCOPES_COMPLETE: [MissingShareScope] extends [never]
  ? true
  : never = true;
void SHARE_SCOPES_COMPLETE;

/** Why a viewer reports an artifact; also a takedown reason. */
export const SHARED_ARTIFACT_REPORT_REASONS = [
  'malware_or_phishing',
  'illegal_content',
  'harassment',
  'private_information',
  'spam',
  'other',
] as const;
export type SharedArtifactReportReason =
  (typeof SHARED_ARTIFACT_REPORT_REASONS)[number];

/** The web page that shows an artifact. */
export function sharedArtifactSharePath(artifactId: string): string {
  return `/share/artifacts/${encodeURIComponent(artifactId)}`;
}

/** The web route that streams the latest revision's bytes. */
export function sharedArtifactContentPath(artifactId: string): string {
  return `/api/v1/shared-artifacts/${encodeURIComponent(artifactId)}/content`;
}

/**
 * The web route that accepts a staged upload's bytes: `PUT` with a desktop
 * key and exactly the staged `Content-Length`. 204 means stored. 429 (this
 * account already has 3 uploads, or 48 MiB of upload buffers, in flight on
 * the server) and 503 (the server is busy, or storage is unavailable) are
 * retried with the same upload: after
 * `Retry-After` when it is sent, otherwise after a short backoff (5 s,
 * doubling). 408 means the body took longer than a minute plus 1 second per
 * 64 KiB; send it again. 409 means the upload expired or was committed:
 * stage a new one. 404, 411 and 422 are not retried.
 */
export function sharedArtifactUploadPath(uploadId: string): string {
  return `/api/v1/shared-artifacts/uploads/${encodeURIComponent(uploadId)}`;
}

/**
 * The latest revision's poster (CAN-8231), served as inert bytes under the
 * same authorization as the content path. 404 when the latest revision has
 * no poster. Reading it never counts as a view.
 */
export function sharedArtifactPosterPath(artifactId: string): string {
  return `/api/v1/shared-artifacts/${encodeURIComponent(artifactId)}/poster`;
}

/**
 * The signed-out report route (CAN-8016): `POST` a `SharedArtifactReportBody`
 * as JSON. Signed-in viewers may use it or `core.sharedArtifact.report`.
 */
export const SHARED_ARTIFACT_REPORT_PATH = '/api/v1/shared-artifacts/reports';

/**
 * The content route always answers `application/octet-stream`; this header
 * carries the revision's media type for the viewer to render.
 */
export const SHARED_ARTIFACT_MEDIA_TYPE_HEADER = 'x-canopy-artifact-media-type';

/**
 * What a desktop user publishes from (CAN-8018). A portable locator, never
 * bytes or a host path: the host that can create artifacts (desktop main)
 * resolves it, reads and prepares the content, and uploads it.
 *
 * - `chatVisual`: a stored `ShowVisual` visual, by its chat message and tool
 *   use. The host checks that the chat belongs to the project and worktree.
 * - `workspaceFile`: a file as the file viewer reads it, relative to a file
 *   root of the worktree (`repoId` or `fileRootLocalId` picks the root when
 *   the worktree has several, as in `RemoteControlFileReadPayload`). The host
 *   refuses anything that resolves outside the worktree's authorized roots.
 * - `workspaceFolder` (CAN-8079): a folder with a top-level `index.html`,
 *   addressed like `workspaceFile`, published as a `site`. Every `.html` file
 *   under it is a page. `relativePath` is never the root itself.
 */
export type SharedArtifactSource =
  | {
      readonly type: 'chatVisual';
      readonly projectId: string;
      readonly worktreeId: string;
      readonly chatId: string;
      readonly messageId: string;
      readonly toolUseId: string;
    }
  | {
      readonly type: 'workspaceFile';
      readonly projectId: string;
      readonly worktreeId: string;
      readonly repoId?: string;
      readonly fileRootLocalId?: string;
      readonly relativePath: string;
    }
  | {
      readonly type: 'workspaceFolder';
      readonly projectId: string;
      readonly worktreeId: string;
      readonly repoId?: string;
      readonly fileRootLocalId?: string;
      readonly relativePath: string;
    };

/**
 * Why a host has no source to update an artifact from (CAN-8323).
 * `chatVisual`: every entry it holds for the artifact is a chat visual,
 * which never changes. `notFound`: no file or folder entry still resolves on
 * this computer, or there is no entry at all.
 */
export type SharedArtifactSourceMissingReason = 'chatVisual' | 'notFound';

/** The source a host last published an artifact from, or why it has none. */
export type SharedArtifactSourceLookup =
  | { readonly source: SharedArtifactSource }
  | {
      readonly source: null;
      readonly reason: SharedArtifactSourceMissingReason;
    };

import type { ShareScope } from '../sharing';
import { isUuid } from '../uuid';
import {
  isSharedArtifactSitePageSegments,
  SHARED_ARTIFACT_SITE_MEDIA_TYPE,
} from './site';

export * from './site';
export * from './live';

export const SHARED_ARTIFACT_KINDS = [
  'html',
  'markdown',
  'image',
  'pdf',
  'site',
] as const;
export type SharedArtifactKind = (typeof SHARED_ARTIFACT_KINDS)[number];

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
  site: [SHARED_ARTIFACT_SITE_MEDIA_TYPE],
} as const satisfies Readonly<
  Record<SharedArtifactKind, readonly [string, ...string[]]>
>;
export type SharedArtifactMediaType =
  (typeof SHARED_ARTIFACT_MEDIA_TYPES)[SharedArtifactKind][number];

export const SHARED_ARTIFACT_ALL_MEDIA_TYPES = [
  ...SHARED_ARTIFACT_MEDIA_TYPES.html,
  ...SHARED_ARTIFACT_MEDIA_TYPES.markdown,
  ...SHARED_ARTIFACT_MEDIA_TYPES.image,
  ...SHARED_ARTIFACT_MEDIA_TYPES.pdf,
  ...SHARED_ARTIFACT_MEDIA_TYPES.site,
] as const;

export function isSharedArtifactMediaTypeForKind(
  kind: SharedArtifactKind,
  mediaType: string,
): boolean {
  const accepted: readonly string[] = SHARED_ARTIFACT_MEDIA_TYPES[kind];
  return accepted.includes(mediaType);
}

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

export function sharedArtifactKindForFileName(
  name: string,
): SharedArtifactKind | undefined {
  const base = name.slice(
    Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\')) + 1,
  );
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return undefined;
  const extension = base.slice(dot).toLowerCase();
  return Object.prototype.hasOwnProperty.call(
    SHARED_ARTIFACT_FILE_EXTENSION_KINDS,
    extension,
  )
    ? SHARED_ARTIFACT_FILE_EXTENSION_KINDS[extension]
    : undefined;
}

export const MAX_SHARED_ARTIFACT_BYTES = 8 * 1024 * 1024;
export const MAX_SHARED_ARTIFACT_RETAINED_REVISIONS = 20;
export const SHARED_ARTIFACT_ORGANIZATION_QUOTA_BYTES = 1024 * 1024 * 1024;
export const SHARED_ARTIFACT_PERSONAL_QUOTA_BYTES = 100 * 1024 * 1024;
export const MAX_SHARED_ARTIFACT_TITLE_LENGTH = 256;
export const SHARED_ARTIFACT_LIST_DEFAULT_LIMIT = 20;
export const SHARED_ARTIFACT_LIST_MAX_LIMIT = 50;
export const MAX_SHARED_ARTIFACT_REPORT_DETAIL_LENGTH = 1000;
export const MAX_SHARED_ARTIFACT_AUTOMATION_ID_LENGTH = 128;
export const MAX_SHARED_ARTIFACT_AUTOMATION_LABEL_LENGTH = 256;
export const SHARED_ARTIFACT_MAX_PEOPLE = 50;
export const SHARED_ARTIFACT_MAX_EMAILS_PER_ADD = 10;

export const SHARED_ARTIFACT_POSTER_MEDIA_TYPES = [
  'image/png',
  'image/webp',
] as const;
export type SharedArtifactPosterMediaType =
  (typeof SHARED_ARTIFACT_POSTER_MEDIA_TYPES)[number];
export const MAX_SHARED_ARTIFACT_POSTER_BYTES = 512 * 1024;
export const MAX_SHARED_ARTIFACT_POSTER_DIMENSION = 1280;

export const SHARED_ARTIFACT_PUBLISH_REQUEST_SUPERSEDED =
  'publishingRequestSuperseded';

export const SHARED_ARTIFACT_SITE_GUIDANCE =
  "To share a site, build one self-contained HTML file, or a folder with index.html and other .html pages linked by relative paths (up to 50 pages, 8 MiB in total once published). Publishing inlines relative images, stylesheets and scripts into each page; relative files can't be fetched at runtime and scripts can't import them. Once shared, a page may also load https images, fonts, scripts and requests; in chat they stay blocked.";

export type SharedArtifactShareScope = ShareScope;
export const SHARED_ARTIFACT_SHARE_SCOPES = [
  'private',
  'team',
  'organization',
] as const satisfies readonly SharedArtifactShareScope[];
type MissingShareScope = Exclude<
  SharedArtifactShareScope,
  (typeof SHARED_ARTIFACT_SHARE_SCOPES)[number]
>;
const SHARE_SCOPES_COMPLETE: [MissingShareScope] extends [never]
  ? true
  : never = true;
void SHARE_SCOPES_COMPLETE;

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

export function sharedArtifactSharePath(artifactId: string): string {
  return `/share/artifacts/${encodeURIComponent(artifactId)}`;
}

function parseUrl(value: string): URL | null {
  return URL.canParse(value) ? new URL(value) : null;
}

function isDecodable(value: string): boolean {
  try {
    decodeURIComponent(value);
    return true;
  } catch {
    return false;
  }
}

export function parseSharedArtifactShareUrl(
  url: string,
  webOrigin: string,
): { readonly path: string } | null {
  const link = parseUrl(url);
  const site = parseUrl(webOrigin);
  if (link === null || site === null) return null;
  if (link.protocol !== 'https:' && link.protocol !== 'http:') return null;
  if (link.origin !== site.origin) return null;
  if (link.username !== '' || link.password !== '') return null;
  const [root, share, artifacts, artifactId, ...page] =
    link.pathname.split('/');
  if (root !== '' || share !== 'share' || artifacts !== 'artifacts')
    return null;
  if (artifactId === undefined || !isUuid(artifactId)) return null;
  if (page.length > 0 && !isSharedArtifactSitePageSegments(page)) return null;
  const path = `${link.pathname}${link.search}${link.hash}`;
  if (path.includes('\\') || !isDecodable(path)) return null;
  return { path };
}

export function sharedArtifactContentPath(artifactId: string): string {
  return `/api/v1/shared-artifacts/${encodeURIComponent(artifactId)}/content`;
}

export function sharedArtifactUploadPath(uploadId: string): string {
  return `/api/v1/shared-artifacts/uploads/${encodeURIComponent(uploadId)}`;
}

export function sharedArtifactPosterPath(artifactId: string): string {
  return `/api/v1/shared-artifacts/${encodeURIComponent(artifactId)}/poster`;
}

export const SHARED_ARTIFACT_REPORT_PATH = '/api/v1/shared-artifacts/reports';

export const SHARED_ARTIFACT_MEDIA_TYPE_HEADER = 'x-canopy-artifact-media-type';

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

export type SharedArtifactSourceMissingReason = 'chatVisual' | 'notFound';

export type SharedArtifactSourceLookup =
  | { readonly source: SharedArtifactSource }
  | {
      readonly source: null;
      readonly reason: SharedArtifactSourceMissingReason;
    };

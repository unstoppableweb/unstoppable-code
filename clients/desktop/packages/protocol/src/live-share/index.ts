import { z } from 'zod';
import { AGENT_SECRET_VALUE_MAX_LENGTH } from '../agent-secrets/names';
import type { LiveShareComment } from '../canopy-core/core/liveShareComment/operations';
import {
  LiveShareAudienceInputSchema,
  type LiveShareAccessKind,
  type LiveShareAudience,
} from '../canopy-core/core/liveShare/operations';
import { LiveShareOwnerLayoutSchema } from '../canopy-core/core/liveShareHost/layout';

export const LIVE_SHARE_FILE_READ_MAX_BYTES = 5 * 1024 * 1024;
export const LIVE_SHARE_FILE_READS_PER_SECOND = 20;
export const LIVE_SHARE_HOST_MAX_VIEWERS = 10;

export const LIVE_SHARE_RANGE_READ_MAX_BYTES = 256 * 1024;
export const LIVE_SHARE_RANGE_READS_PER_SECOND = 32;
export const LIVE_SHARE_RANGE_READ_BYTES_PER_SECOND = 8 * 1024 * 1024;
export const LIVE_SHARE_RANGE_READ_BURST_BYTES = 16 * 1024 * 1024;
export const LIVE_SHARE_RANGE_CHECK_MARGIN_BYTES =
  10 * AGENT_SECRET_VALUE_MAX_LENGTH;
export const LIVE_SHARE_RANGE_READS_IN_FLIGHT_PER_DEVICE = 2;
export const LIVE_SHARE_RANGE_READS_IN_FLIGHT_PER_SHARE = 4;
export const LIVE_SHARE_RANGE_READS_IN_FLIGHT = 8;
export const LIVE_SHARE_RANGE_CALLS_PER_SECOND = 64;
export const LIVE_SHARE_DOCUMENT_MAX_BYTES = 25 * 1024 * 1024;
export const LIVE_SHARE_VIDEO_MAX_BYTES = 100 * 1024 * 1024;

export type LiveShareRangeFileKind = 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'video';

const RANGE_FILE_KINDS: ReadonlyMap<
  string,
  { readonly kind: LiveShareRangeFileKind; readonly mediaType: string }
> = new Map([
  ['.pdf', { kind: 'pdf', mediaType: 'application/pdf' }],
  [
    '.docx',
    {
      kind: 'docx',
      mediaType:
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    },
  ],
  [
    '.xlsx',
    {
      kind: 'xlsx',
      mediaType:
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    },
  ],
  [
    '.pptx',
    {
      kind: 'pptx',
      mediaType:
        'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    },
  ],
  ['.mp4', { kind: 'video', mediaType: 'video/mp4' }],
  ['.m4v', { kind: 'video', mediaType: 'video/mp4' }],
  ['.webm', { kind: 'video', mediaType: 'video/webm' }],
]);

export function liveShareRangeFileKind(fileName: string): {
  readonly kind: LiveShareRangeFileKind;
  readonly mediaType: string;
} | null {
  const name = fileName.slice(
    Math.max(fileName.lastIndexOf('/'), fileName.lastIndexOf('\\')) + 1,
  );
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return null;
  return RANGE_FILE_KINDS.get(name.slice(dot).toLowerCase()) ?? null;
}

export function liveShareRangeFileMaxBytes(
  kind: LiveShareRangeFileKind,
): number {
  return kind === 'video'
    ? LIVE_SHARE_VIDEO_MAX_BYTES
    : LIVE_SHARE_DOCUMENT_MAX_BYTES;
}

export const LIVE_SHARE_WITHHELD_FILE_REASONS = [
  'credential-shaped',
  'app-internal',
  'symlink-escaping',
  'hard-link',
  'oversized',
] as const;
export type LiveShareWithheldFileReason =
  (typeof LIVE_SHARE_WITHHELD_FILE_REASONS)[number];

const CREDENTIAL_SEGMENTS: ReadonlySet<string> = new Set([
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.docker',
  '.azure',
  '.gcloud',
  '.terraform',
]);
const CREDENTIAL_BASENAMES: ReadonlySet<string> = new Set([
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.dockercfg',
  '.vault-token',
  '.boto',
  '.s3cfg',
  '.terraformrc',
  '.mcp.json',
  '.claude.json',
  '.dev.vars',
  '.netrc',
  '.envrc',
  '.htpasswd',
  'kubeconfig',
  '.pgpass',
  '.pypirc',
  '.git-credentials',
  'auth.json',
  'credentials',
  'credentials.json',
  'credentials.toml',
  'token.json',
  'tokens.json',
  'client_secret.json',
  '.bash_history',
  '.zsh_history',
  '.sh_history',
  '.python_history',
  '.psql_history',
  '.mysql_history',
  '.node_repl_history',
  '.irb_history',
  '.zhistory',
  '.histfile',
  'fish_history',
  '.sqlite_history',
  '.rediscli_history',
  '.rhistory',
  '.lesshst',
]);
const CREDENTIAL_BASENAME =
  /^(?:\.env(?:\..*)?|.*\.env|secrets?\..*|.*\.secrets?|.*\.credentials|service[-_]?account.*\.json|.*-adminsdk-.*\.json|client_secret.*\.json|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*\.(?:pem|key|p12|pfx|jks|keystore|kdbx|tfvars|tfstate(?:\.backup)?|p8|ppk|gpg|asc))$/;

const CREDENTIAL_FOLDER_PATHS: readonly string[] = ['.config/gcloud'];

const CREDENTIAL_PATH_SUFFIXES: readonly string[] = [
  'gh/hosts.yml',
  '.claude/settings.local.json',
  '.claude/.credentials.json',
  '.cursor/mcp.json',
  '.vscode/mcp.json',
];

function normalizedSegment(segment: string): string {
  return segment
    .toLowerCase()
    .replace(/:.*$/, '')
    .replace(/[. ]+$/, '');
}

export function isCredentialShapedLiveSharePath(relativePath: string): boolean {
  const segments = relativePath.split(/[\\/]+/).map(normalizedSegment);
  const name = segments[segments.length - 1] ?? '';
  const path = segments.join('/');
  return (
    segments.some((segment) => CREDENTIAL_SEGMENTS.has(segment)) ||
    CREDENTIAL_BASENAMES.has(name) ||
    CREDENTIAL_BASENAME.test(name) ||
    CREDENTIAL_PATH_SUFFIXES.some(
      (suffix) => path === suffix || path.endsWith(`/${suffix}`),
    ) ||
    CREDENTIAL_FOLDER_PATHS.some(
      (folder) =>
        path === folder ||
        path.startsWith(`${folder}/`) ||
        path.includes(`/${folder}/`),
    )
  );
}

export function isAppInternalLiveSharePath(
  relativePath: string,
  managedDirName: string | null,
): boolean {
  const segments = relativePath.split(/[\\/]+/).map(normalizedSegment);
  return segments.some(
    (segment) =>
      segment === '.git' ||
      (managedDirName !== null &&
        segment === normalizedSegment(managedDirName)),
  );
}

export function liveSharePathWithheldReason(
  relativePath: string,
  managedDirName: string | null,
): LiveShareWithheldFileReason | null {
  if (isAppInternalLiveSharePath(relativePath, managedDirName))
    return 'app-internal';
  if (isCredentialShapedLiveSharePath(relativePath)) return 'credential-shaped';
  return null;
}

const shareEntityId = z.string().min(1).max(256);

export const LiveShareEntryRefSchema = z.strictObject({
  kind: z.enum(['worktree', 'coworkEntry']),
  projectId: shareEntityId,
  entryId: shareEntityId,
  title: z.string().trim().min(1).max(256),
});
export type LiveShareEntryRef = z.output<typeof LiveShareEntryRefSchema>;

export const LIVE_SHARE_MAX_EMAILS_PER_ADD = 10;

export const LiveShareOwnerChatSchema = z.strictObject({
  projectId: shareEntityId,
  entryId: shareEntityId,
  chatId: shareEntityId,
});
export type LiveShareOwnerChat = z.output<typeof LiveShareOwnerChatSchema>;

export const LiveShareOwnerCommentRequestSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('comments'),
    chat: LiveShareOwnerChatSchema,
  }),
  z.strictObject({
    type: z.literal('deleteComment'),
    chat: LiveShareOwnerChatSchema,
    commentId: z.uuid(),
  }),
  z.strictObject({
    type: z.literal('createComment'),
    chat: LiveShareOwnerChatSchema,
    commentId: z.uuid(),
    body: z
      .string()
      .min(1)
      .max(16 * 1024),
  }),
]);
export type LiveShareOwnerCommentRequest = z.output<
  typeof LiveShareOwnerCommentRequestSchema
>;

export type LiveShareOwnerCommentResult =
  | { readonly ok: true; readonly comments: readonly LiveShareComment[] }
  | { readonly ok: true; readonly deleted: boolean }
  | { readonly ok: true; readonly comment: LiveShareComment }
  | {
      readonly ok: false;
      readonly reason:
        | 'unavailable'
        | 'failed'
        | 'tooLarge'
        | 'rateLimited'
        | 'chatFull';
    };

export const LIVE_SHARE_MAX_TITLES_PER_REQUEST = 256;

export const LiveShareOwnerTitlesRequestSchema = z.strictObject({
  type: z.literal('titles'),
  entries: z
    .array(LiveShareEntryRefSchema)
    .min(1)
    .max(LIVE_SHARE_MAX_TITLES_PER_REQUEST),
});
export type LiveShareOwnerTitlesRequest = z.output<
  typeof LiveShareOwnerTitlesRequestSchema
>;

export type LiveShareOwnerTitlesResult =
  | { readonly ok: true; readonly updated: number }
  | { readonly ok: false; readonly reason: 'unavailable' | 'failed' };

export const LiveShareOwnerLayoutRequestSchema = z.strictObject({
  type: z.literal('layout'),
  projectId: shareEntityId,
  entryId: shareEntityId,
  layout: LiveShareOwnerLayoutSchema,
});
export type LiveShareOwnerLayoutRequest = z.output<
  typeof LiveShareOwnerLayoutRequestSchema
>;

export const LiveShareOwnerLayoutWantedRequestSchema = z.strictObject({
  type: z.literal('layoutWanted'),
});

export type LiveShareOwnerLayoutWantedResult =
  | {
      readonly ok: true;
      readonly entries: readonly {
        readonly projectId: string;
        readonly entryId: string;
      }[];
    }
  | { readonly ok: false; readonly reason: 'unavailable' };

export type LiveShareOwnerLayoutResult =
  | { readonly ok: true; readonly published: boolean }
  | { readonly ok: false; readonly reason: 'unavailable' | 'failed' };

export const LiveShareOwnerRequestSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('state'), entry: LiveShareEntryRefSchema }),
  z.strictObject({
    type: z.literal('viewing'),
    entry: LiveShareEntryRefSchema,
  }),
  z.strictObject({
    type: z.literal('add'),
    entry: LiveShareEntryRefSchema,
    emails: z
      .array(z.string().trim().min(3).max(256))
      .min(1)
      .max(LIVE_SHARE_MAX_EMAILS_PER_ADD),
  }),
  z.strictObject({
    type: z.literal('remove'),
    entry: LiveShareEntryRefSchema,
    viewerId: z.uuid(),
  }),
  z.strictObject({
    type: z.literal('audience'),
    entry: LiveShareEntryRefSchema,
    audience: LiveShareAudienceInputSchema,
    organizationId: z.uuid().optional(),
  }),
]);
export type LiveShareOwnerRequest = z.output<
  typeof LiveShareOwnerRequestSchema
>;

export interface LiveSharePerson {
  readonly email: string;
  readonly name?: string;
  readonly image?: string;
  readonly external?: boolean;
}

export interface LiveShareKeyedPerson {
  readonly key: string;
  readonly name?: string;
  readonly image?: string;
  readonly external: boolean;
}

export async function liveSharePersonKey(
  shareId: string,
  email: string,
): Promise<string> {
  const subtle =
    typeof globalThis.crypto === 'object' ? globalThis.crypto.subtle : null;
  if (!subtle) throw new Error('WebCrypto is unavailable.');
  const digest = await subtle.digest(
    'SHA-256',
    new TextEncoder().encode(
      `live-share-person\n${shareId}\n${email.trim().toLowerCase()}`,
    ),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

export interface LiveShareOwnerPerson extends LiveSharePerson {
  readonly viewerId: string;
  readonly addedAt: string;
  readonly invited: boolean;
  readonly viewing: boolean;
  readonly following: boolean;
  readonly access?: LiveShareAccessKind;
  readonly chatIds?: readonly string[];
}

export interface LiveShareOwnerState {
  readonly canShare: boolean;
  readonly shareId: string | null;
  readonly people: readonly LiveShareOwnerPerson[];
  readonly maxViewers: number;
  readonly audience?: LiveShareAudience;
  readonly organizationId?: string | null;
}

export type LiveShareAddRefusal =
  | 'viewerLimit'
  | 'outsideSharingDisabled'
  | 'rateLimited'
  | 'failed';

export type LiveShareOwnerResult =
  | {
      readonly ok: true;
      readonly state: LiveShareOwnerState;
      readonly refused?: readonly {
        readonly email: string;
        readonly reason: LiveShareAddRefusal;
      }[];
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'unavailable'
        | 'failed'
        | 'workspaceUnverified'
        | 'organizationChanged'
        | 'audienceUnavailable';
    };

export interface LiveShareSharedWithMeRow {
  readonly grantId: string;
  readonly shareId: string;
  readonly kind: 'worktree' | 'coworkEntry';
  readonly title: string;
  readonly ownerName: string;
  readonly ownerImage: string | null;
  readonly entryName?: string;
  readonly sharedAt: string;
  readonly ownerOnline: boolean | null;
  readonly removable?: boolean;
  readonly unread?: boolean;
  readonly invited?: boolean;
}

export function liveShareRowHasNews(row: LiveShareSharedWithMeRow): boolean {
  return row.unread === true || row.invited === true;
}

export interface LiveSharePresenceNoticePerson {
  readonly viewerId: string;
  readonly email: string;
  readonly name?: string;
}

export const LIVE_SHARE_VIEWER_STATUSES = [
  'connecting',
  'connected',
  'offline',
  'reconnecting',
  'removed',
] as const;
export type LiveShareViewerStatus = (typeof LIVE_SHARE_VIEWER_STATUSES)[number];

export const LiveShareViewerRequestSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('list') }),
  z.strictObject({ type: z.literal('open'), grantId: z.uuid() }),
  z.strictObject({ type: z.literal('close'), grantId: z.uuid() }),
  z.strictObject({
    type: z.literal('call'),
    grantId: z.uuid(),
    operation: z.string().min(1).max(128),
    params: z.record(z.string(), z.unknown()),
  }),
  z.strictObject({
    type: z.literal('subscribe'),
    grantId: z.uuid(),
    subscriptionId: z.string().min(1).max(64),
    operation: z.string().min(1).max(128),
    params: z.record(z.string(), z.unknown()),
  }),
  z.strictObject({
    type: z.literal('unsubscribe'),
    grantId: z.uuid(),
    subscriptionId: z.string().min(1).max(64),
  }),
  z.strictObject({
    type: z.literal('follow'),
    grantId: z.uuid(),
    following: z.boolean(),
  }),
  z.strictObject({
    type: z.literal('mediaOpen'),
    grantId: z.uuid(),
    fileRootId: z.string().min(1).max(512),
    relativePath: z.string().min(1).max(4096),
  }),
  z.strictObject({
    type: z.literal('mediaClose'),
    grantId: z.uuid(),
    url: z.string().min(1).max(256),
  }),
  z.strictObject({ type: z.literal('dismiss'), grantId: z.uuid() }),
]);

export interface LiveShareMediaOpenResult {
  readonly url: string;
}
export type LiveShareViewerRequest = z.output<
  typeof LiveShareViewerRequestSchema
>;

export type LiveShareViewerResult =
  | { readonly ok: true; readonly value: unknown }
  | {
      readonly ok: false;
      readonly reason: 'unavailable' | 'removed' | 'offline' | 'failed';
      readonly message: string;
      readonly code?: string;
    };

export type LiveShareViewerEvent =
  | {
      readonly type: 'sharedWithMe';
      readonly shares: readonly LiveShareSharedWithMeRow[];
    }
  | {
      readonly type: 'status';
      readonly grantId: string;
      readonly status: LiveShareViewerStatus;
      readonly title?: string;
      readonly viewing?: number;
      readonly serves?: readonly string[];
      readonly people?: readonly LiveShareKeyedPerson[];
    }
  | {
      readonly type: 'frame';
      readonly grantId: string;
      readonly subscriptionId: string;
      readonly frame: unknown;
    }
  | { readonly type: 'ownerPresenceChanged' }
  | {
      readonly type: 'ownerPresenceNotice';
      readonly projectId: string;
      readonly entryId: string;
      readonly joined: readonly LiveSharePresenceNoticePerson[];
      readonly left: readonly LiveSharePresenceNoticePerson[];
    }
  | { readonly type: 'ownerCommentsChanged'; readonly chatId: string }
  | { readonly type: 'openShare'; readonly shareId: string }
  | { readonly type: 'reset' };

export function uniqueLiveShareEntries<T>(
  entries: readonly (readonly [string, T])[],
): [string, T][] {
  const seen = new Set<string>();
  return entries.map(([key, value]) => {
    let unique = key;
    for (let suffix = 2; seen.has(unique); suffix += 1)
      unique = `${key}#${suffix}`;
    seen.add(unique);
    return [unique, value];
  });
}

export {
  classifyLiveShareBrowserUrl,
  pruneLiveShareLayout,
  type LiveShareBrowserUrlClass,
} from './layout-rules';

const LIVE_SHARE_PREVIEW_KEY_PREFIX = 'live-share-';
const LIVE_SHARE_GRANT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function liveSharePreviewScopeKey(grantId: string): string {
  return `${LIVE_SHARE_PREVIEW_KEY_PREFIX}${grantId}`;
}

export function liveSharePreviewScopeGrant(key: string): string | null {
  if (!key.startsWith(LIVE_SHARE_PREVIEW_KEY_PREFIX)) return null;
  const grantId = key.slice(LIVE_SHARE_PREVIEW_KEY_PREFIX.length);
  return LIVE_SHARE_GRANT_ID.test(grantId) ? grantId : null;
}

import { z } from 'zod';
import type { LiveShareComment } from '../canopy-core/core/liveShareComment/operations';

/**
 * Live share host rules shared by core, the host transport and the viewer
 * (CAN-10120, docs/live-share.md). Environment-neutral: constants and pure
 * path checks only.
 */

/** The principal a live-share viewer's calls run as on the host: one per grant. */
export function liveSharePrincipalId(grantId: string): string {
  return `live-share:${grantId}`;
}

/** Largest file a viewer may read, in bytes (D13). */
export const LIVE_SHARE_FILE_READ_MAX_BYTES = 5 * 1024 * 1024;
/** File reads one viewer may make per second (D13). */
export const LIVE_SHARE_FILE_READS_PER_SECOND = 20;
/** Viewers one entry may have, pending invites included (D13). */
export const LIVE_SHARE_HOST_MAX_VIEWERS = 10;

/** Why the host left a file out of a viewer's listing or refused to read it. */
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
  // Shell and REPL histories often hold pasted tokens.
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

/** Folders whose files are credentials wherever they sit, such as gcloud's. */
const CREDENTIAL_FOLDER_PATHS: readonly string[] = ['.config/gcloud'];

/** Files whose folder makes them credentials (an app's token file). */
const CREDENTIAL_PATH_SUFFIXES: readonly string[] = [
  'gh/hosts.yml',
  '.claude/settings.local.json',
  '.claude/.credentials.json',
  '.cursor/mcp.json',
  '.vscode/mcp.json',
];

/**
 * A path segment as Windows resolves it: an alternate data stream suffix
 * (`.env::$DATA`) and trailing dots and spaces don't change the file.
 */
function normalizedSegment(segment: string): string {
  return segment
    .toLowerCase()
    .replace(/:.*$/, '')
    .replace(/[. ]+$/, '');
}

/**
 * Whether a root-relative path looks like it holds credentials, whatever
 * its content: key and certificate files, dotenv files, package registry and
 * cloud credential files, and anything under a credential folder. Revived
 * from the removed shared-container publisher
 * (`isCredentialShapedSharedContainerPath`) and widened with the pipeline
 * package analyzer's names. One list for every live-share read.
 */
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

/**
 * Whether a root-relative path is app data a viewer never sees: any `.git`
 * segment, and in a Cowork root the managed app folder (such as `.canopy`)
 * whose name the host passes in.
 */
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

/** The reason a path is withheld by name alone, or null when it may be shown. */
export function liveSharePathWithheldReason(
  relativePath: string,
  managedDirName: string | null,
): LiveShareWithheldFileReason | null {
  if (isAppInternalLiveSharePath(relativePath, managedDirName))
    return 'app-internal';
  if (isCredentialShapedLiveSharePath(relativePath)) return 'credential-shaped';
  return null;
}

// ===========================================================================
// Desktop surfaces (CAN-10120): what the owner's Share dialog and the
// viewer's "Shared with you" list and view exchange with their host.
// ===========================================================================

const shareEntityId = z.string().min(1).max(256);

/** The worktree or Cowork work entry an owner shares. */
export const LiveShareEntryRefSchema = z.strictObject({
  kind: z.enum(['worktree', 'coworkEntry']),
  projectId: shareEntityId,
  entryId: shareEntityId,
  title: z.string().trim().min(1).max(256),
});
export type LiveShareEntryRef = z.output<typeof LiveShareEntryRefSchema>;

/** Emails one Add may carry. */
export const LIVE_SHARE_MAX_EMAILS_PER_ADD = 10;

/** One of the owner's own chats, for its live share comments (CAN-10119). */
export const LiveShareOwnerChatSchema = z.strictObject({
  projectId: shareEntityId,
  entryId: shareEntityId,
  chatId: shareEntityId,
});
export type LiveShareOwnerChat = z.output<typeof LiveShareOwnerChatSchema>;

/** The owner's reads and deletes of viewers' messages in their chats. */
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
]);
export type LiveShareOwnerCommentRequest = z.output<
  typeof LiveShareOwnerCommentRequestSchema
>;

export type LiveShareOwnerCommentResult =
  | { readonly ok: true; readonly comments: readonly LiveShareComment[] }
  | { readonly ok: true; readonly deleted: boolean }
  | { readonly ok: false; readonly reason: 'unavailable' | 'failed' };

export const LiveShareOwnerRequestSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('state'), entry: LiveShareEntryRefSchema }),
  /**
   * Who is watching now, for the header button: the last read's people with
   * fresh presence, no web call (a full read when there's none yet).
   */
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
]);
export type LiveShareOwnerRequest = z.output<
  typeof LiveShareOwnerRequestSchema
>;

/** A person on the owner's share, as the dialog lists them. */
export interface LiveShareOwnerPerson {
  readonly viewerId: string;
  /** The email as the owner entered it. */
  readonly email: string;
  readonly addedAt: string;
  /** Never admitted on this computer yet; shown as "Invited". */
  readonly invited: boolean;
  /** Watching now (D15). */
  readonly viewing: boolean;
}

export interface LiveShareOwnerState {
  /** Whether the owner may add people (`canopy-live-share`, D27). */
  readonly canShare: boolean;
  readonly shareId: string | null;
  readonly people: readonly LiveShareOwnerPerson[];
  readonly maxViewers: number;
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
      /** Per email, for an Add: why it was refused, when it was. */
      readonly refused?: readonly {
        readonly email: string;
        readonly reason: LiveShareAddRefusal;
      }[];
    }
  | {
      readonly ok: false;
      /**
       * `workspaceUnverified`: the server couldn't confirm who owns the
       * entry's workspace (CAN-10169); `organizationChanged`: the workspace
       * now belongs to another organization than the share.
       */
      readonly reason:
        | 'unavailable'
        | 'failed'
        | 'workspaceUnverified'
        | 'organizationChanged';
    };

/** A share the viewer can watch, as "Shared with you" lists it. */
export interface LiveShareSharedWithMeRow {
  readonly grantId: string;
  readonly shareId: string;
  readonly kind: 'worktree' | 'coworkEntry';
  readonly title: string;
  readonly ownerName: string;
  readonly ownerImage: string | null;
  readonly sharedAt: string;
  /** Whether the owner's computer is reachable; null while unknown. */
  readonly ownerOnline: boolean | null;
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
]);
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

/** What the viewer's host pushes to its windows. */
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
    }
  | {
      readonly type: 'frame';
      readonly grantId: string;
      readonly subscriptionId: string;
      readonly frame: unknown;
    }
  /** Who is watching one of this owner's shares changed (D15). */
  | { readonly type: 'ownerPresenceChanged' }
  /**
   * A viewer wrote or deleted a message in one of this owner's shared chats
   * (CAN-10119); the owner's chat reads its comments again.
   */
  | { readonly type: 'ownerCommentsChanged'; readonly chatId: string }
  /** The account signed out or changed: forget every share and view. */
  | { readonly type: 'reset' };

/**
 * A record's entries with keys made unique: redacting keys can map two of
 * them to the same marker, and neither value should silently disappear.
 * Later duplicates get `#2`, `#3`, … in order.
 */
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

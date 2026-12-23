import { z } from 'zod';
import { AGENT_SECRET_VALUE_MAX_LENGTH } from '../agent-secrets/names';
import type { LiveShareComment } from '../canopy-core/core/liveShareComment/operations';
import { LiveShareOwnerLayoutSchema } from '../canopy-core/core/liveShareHost/layout';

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

/**
 * Byte-range reads (CAN-10565, part 2): the files a viewer's file view
 * renders from bytes (PDF, Office, video) are read in chunks rather than
 * whole, so a video streams and seeks.
 */
/** Largest chunk one range read returns, in bytes. */
export const LIVE_SHARE_RANGE_READ_MAX_BYTES = 256 * 1024;
/** Range reads one viewer device may make per second, apart from other reads. */
export const LIVE_SHARE_RANGE_READS_PER_SECOND = 32;
/** Bytes one viewer device's range reads may return per second, sustained. */
export const LIVE_SHARE_RANGE_READ_BYTES_PER_SECOND = 8 * 1024 * 1024;
/** Bytes one viewer device may read in a burst before the sustained rate applies. */
export const LIVE_SHARE_RANGE_READ_BURST_BYTES = 16 * 1024 * 1024;
/**
 * Bytes either side of a range read that the owner's computer checks with
 * it for recorded agent secrets, so a viewer can't split a secret across
 * two ranges of its choosing. Ten times the longest recorded value (160
 * KiB): the longest form the detector matches is the percent-encoding of a
 * value of 3-byte characters, nine bytes a character.
 */
export const LIVE_SHARE_RANGE_CHECK_MARGIN_BYTES =
  10 * AGENT_SECRET_VALUE_MAX_LENGTH;
/** Range reads one viewer device has served at once (owner side). */
export const LIVE_SHARE_RANGE_READS_IN_FLIGHT_PER_DEVICE = 2;
/** Range reads the owner's computer serves at once, per share and in all. */
export const LIVE_SHARE_RANGE_READS_IN_FLIGHT_PER_SHARE = 4;
export const LIVE_SHARE_RANGE_READS_IN_FLIGHT = 8;
/** Range read calls one viewer device may send a second, before any check. */
export const LIVE_SHARE_RANGE_CALLS_PER_SECOND = 64;
/** Largest document (PDF, Word, Excel, PowerPoint) a viewer assembles, in bytes. */
export const LIVE_SHARE_DOCUMENT_MAX_BYTES = 25 * 1024 * 1024;
/** Largest video a viewer streams, in bytes. */
export const LIVE_SHARE_VIDEO_MAX_BYTES = 100 * 1024 * 1024;

/** What a range read serves; never text, which keeps its redaction. */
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

/**
 * The kind and media type a range read serves a file as, by the lowercase
 * extension of its name, or null when range reads don't serve it.
 */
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

/** The most a viewer reads of a file of `kind`, in bytes. */
export function liveShareRangeFileMaxBytes(
  kind: LiveShareRangeFileKind,
): number {
  return kind === 'video'
    ? LIVE_SHARE_VIDEO_MAX_BYTES
    : LIVE_SHARE_DOCUMENT_MAX_BYTES;
}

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
  /**
   * The owner's own room message (CAN-10563): everyone in the chat sees it,
   * and it never reaches the agent. Main records the owner's name with it.
   */
  z.strictObject({
    type: z.literal('createComment'),
    chat: LiveShareOwnerChatSchema,
    commentId: z.uuid(),
    // Core checks the 16 KiB in UTF-8 bytes (`LIVE_SHARE_COMMENT_MAX_BYTES`,
    // not imported here: that module imports this one).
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
      /** `tooLarge`, `rateLimited`, `chatFull`: why an owner's message was refused. */
      readonly reason:
        | 'unavailable'
        | 'failed'
        | 'tooLarge'
        | 'rateLimited'
        | 'chatFull';
    };

/** Entries one titles request may carry. */
export const LIVE_SHARE_MAX_TITLES_PER_REQUEST = 256;

/**
 * Entries' titles as the owner's rows show them now (CAN-10561). The owner's
 * window sends the ones that changed (all of them once it opens); main keeps
 * the shared ones' titles current on the host list and the web, so a rename
 * reaches viewers within one "Shared with you" read.
 */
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
  /** `updated`: shared entries whose title changed. */
  | { readonly ok: true; readonly updated: number }
  | { readonly ok: false; readonly reason: 'unavailable' | 'failed' };

/**
 * The owner's main window layout for one shared entry (CAN-10565), sent
 * while someone views it. Main hands it to core, which keeps only what live
 * share serves and sends it to the entry's viewers.
 */
export const LiveShareOwnerLayoutRequestSchema = z.strictObject({
  type: z.literal('layout'),
  projectId: shareEntityId,
  entryId: shareEntityId,
  layout: LiveShareOwnerLayoutSchema,
});
export type LiveShareOwnerLayoutRequest = z.output<
  typeof LiveShareOwnerLayoutRequestSchema
>;

/**
 * The shared entries someone views now, whose layout the owner's window
 * publishes (CAN-10565). Asked once the window opens and after each
 * `ownerPresenceChanged`.
 */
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
  /** `published`: the entry is shared, so viewers get the layout. */
  | { readonly ok: true; readonly published: boolean }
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

/**
 * A person as live share shows them (CAN-10562): the email the owner
 * entered for their grant (the name their messages are recorded under),
 * and once they've opened the share, their registered name and avatar and
 * whether they're outside the share's organization. A pending invite has the
 * email alone. Room mode's `@` menu reads the same records.
 */
export interface LiveSharePerson {
  /** The email as the owner entered it. */
  readonly email: string;
  /** Their account's display name. */
  readonly name?: string;
  /** Their account's avatar, from the web's account-avatar URL prefix. */
  readonly image?: string;
  /** Outside the share's organization: shown with the email and External. */
  readonly external?: boolean;
}

/**
 * A person as a viewer's hello names them (CAN-10562): never their email.
 * `key` is {@link liveSharePersonKey} of the email the owner entered for
 * their grant, which is also the name their messages were recorded under,
 * so a viewer can match a message's author without learning anyone's email
 * from the hello.
 */
export interface LiveShareKeyedPerson {
  readonly key: string;
  readonly name?: string;
  readonly image?: string;
  readonly external: boolean;
}

/**
 * The key a share's hello names a person by: SHA-256 (hex) of the share id
 * and the recorded email, trimmed and lowercased. Per share, so keys from
 * two shares can't be joined; a viewer computes it from a message's
 * recorded author. Rejects where WebCrypto is unavailable.
 */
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

/** A person on the owner's share, as the dialog lists them. */
export interface LiveShareOwnerPerson extends LiveSharePerson {
  readonly viewerId: string;
  readonly addedAt: string;
  /** Never admitted on this computer yet; shown as "Invited". */
  readonly invited: boolean;
  /** Watching now (D15). */
  readonly viewing: boolean;
  /** Following the owner's view now (CAN-10565); false when not here. */
  readonly following: boolean;
  /**
   * The chats they have open now (CAN-10563): room mode turns on in these.
   * Empty while they aren't here, or from a viewer on an earlier version,
   * which never says.
   */
  readonly chatIds?: readonly string[];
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
  /**
   * The worktree's or work entry's own name ("tarsier"), from the owner's
   * computer once this viewer has connected to it (CAN-10561); absent
   * until then, and from an owner on an earlier version.
   */
  readonly entryName?: string;
  readonly sharedAt: string;
  /**
   * Whether the owner's computer is reachable and lets this viewer in; null
   * while unknown. False once it refused this share (its entry is gone, or
   * access ended), whatever the relay says of the computer (CAN-10738).
   */
  readonly ownerOnline: boolean | null;
  /**
   * Whether this person can remove the row from their sidebar (CAN-10738):
   * their web serves it. Absent reads as no.
   */
  readonly removable?: boolean;
  /**
   * Something happened in the entry since this person last had it open
   * (CAN-10740): the row shows the unread dot. Absent from a web on an
   * earlier version, which reports no activity.
   */
  readonly unread?: boolean;
  /** This person was invited and hasn't opened the share yet (CAN-10740). */
  readonly invited?: boolean;
}

/**
 * Whether a "Shared with you" row has something new for the sidebar to
 * point at (CAN-10740): unread activity or an invite never opened.
 */
export function liveShareRowHasNews(row: LiveShareSharedWithMeRow): boolean {
  return row.unread === true || row.invited === true;
}

/** A person in a presence notice: who joined or left (CAN-10740). */
export interface LiveSharePresenceNoticePerson {
  readonly viewerId: string;
  readonly email: string;
  /** Their registered name, once they opened the share (CAN-10562). */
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
  /** Whether this viewer follows the owner's view now (CAN-10565). */
  z.strictObject({
    type: z.literal('follow'),
    grantId: z.uuid(),
    following: z.boolean(),
  }),
  /**
   * A URL the viewer's window reads one shared PDF, Office file or video
   * from, in ranges (CAN-10565, part 2): {@link LiveShareMediaOpenResult}.
   * Valid until `mediaClose`, the view closing or the viewer's removal.
   */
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
  /**
   * Removes the share from this person's "Shared with you" list
   * (CAN-10738). The owner's grant stands; the owner adding them again
   * brings it back.
   */
  z.strictObject({ type: z.literal('dismiss'), grantId: z.uuid() }),
]);

/** The value of a `mediaOpen` viewer request. */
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
      /**
       * The hello features the owner's computer serves this view
       * (CAN-10565): `layout` to follow, `tunnel` for its dev servers,
       * `room` for room mode (CAN-10563). Empty for an owner on an earlier
       * version.
       */
      readonly serves?: readonly string[];
      /**
       * The share's accepted people, by key, from a host that sends them
       * (CAN-10562); absent from a host on an earlier version.
       */
      readonly people?: readonly LiveShareKeyedPerson[];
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
   * People joined or left one of this owner's shared entries (CAN-10740):
   * the owner's window says so ("Sergii joined"). A viewer who drops and
   * comes back within the settle time is neither.
   */
  | {
      readonly type: 'ownerPresenceNotice';
      readonly projectId: string;
      readonly entryId: string;
      readonly joined: readonly LiveSharePresenceNoticePerson[];
      readonly left: readonly LiveSharePresenceNoticePerson[];
    }
  /**
   * A viewer wrote or deleted a message in one of this owner's shared chats
   * (CAN-10119); the owner's chat reads its comments again.
   */
  | { readonly type: 'ownerCommentsChanged'; readonly chatId: string }
  /**
   * Open this share once the person's list holds it (CAN-10741): the invite
   * email's Join reached the app. Nothing opens for a share the list never
   * shows.
   */
  | { readonly type: 'openShare'; readonly shareId: string }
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

export {
  classifyLiveShareBrowserUrl,
  pruneLiveShareLayout,
  type LiveShareBrowserUrlClass,
} from './layout-rules';

const LIVE_SHARE_PREVIEW_KEY_PREFIX = 'live-share-';
const LIVE_SHARE_GRANT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The in-app browser's preview-scope key of a share's followed pages
 * (CAN-10565): beside paired computers' previews, never saved or given to
 * agents.
 */
export function liveSharePreviewScopeKey(grantId: string): string {
  return `${LIVE_SHARE_PREVIEW_KEY_PREFIX}${grantId}`;
}

/** The grant a preview-scope key names, or null for a paired computer's. */
export function liveSharePreviewScopeGrant(key: string): string | null {
  if (!key.startsWith(LIVE_SHARE_PREVIEW_KEY_PREFIX)) return null;
  const grantId = key.slice(LIVE_SHARE_PREVIEW_KEY_PREFIX.length);
  return LIVE_SHARE_GRANT_ID.test(grantId) ? grantId : null;
}

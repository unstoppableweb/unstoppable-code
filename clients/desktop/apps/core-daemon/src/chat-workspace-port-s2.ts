import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync as lstatSyncFromDisk,
  openSync,
  readFileSync as readFileSyncFromDisk,
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { WorkspacePort } from '@canopy/core-runtime/node/chat/host/workspace';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import { w5CommitLogLocation } from '@canopy/core-runtime/node/w5/commit-log/data-root';
import type { W5FileRead } from '@canopy/core-runtime/node/w5/file-store';
import {
  CoreWorkspaceRecordsWorkspaceIdSchema,
  w5ManifestImagePath,
  w5WorktreesImagePath,
} from '@canopy/core-runtime/node/w5/record-image-repositories';
import {
  worktreeCheckoutNameOfRow,
  worktreeIdOfRow,
  worktreeStorageKeyOfRow,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  readWorktreeList,
  type WorkspaceWorktreeReadRow,
} from '@canopy/core-runtime/node/workspace/read-formats';
import {
  LEGACY_WORKTREE_CHECKOUTS_DIR,
  WORKTREE_CHECKOUT_ROOT_MANIFEST_KEY,
  worktreeCheckoutRootOfManifest,
} from '@canopy/core-runtime/node/workspace/worktree-checkout-location';
import {
  resolveWorktreeStoreRoots,
  worktreeStorePath,
} from '@canopy/core-runtime/node/worktree/storage-layout';
import {
  CHAT_SCOPE_UNSERVED_CODES,
  classifyChatScopeProject,
} from '@canopy/protocol/chat-targets';

/** Typed refusal codes for chat scopes the v1 daemon chat host does not serve (CAN-9199 Q2). */
export type DaemonWorkspaceS2ScopeUnservedCode =
  | 'code_review_scope_unserved'
  | 'cowork_scope_unserved'
  | 'plan_explore_scope_unserved'
  | 'bot_scope_unserved'
  | 'workspace_scope_unverified';

export class DaemonWorkspaceS2ScopeUnservedError extends Error {
  constructor(
    readonly code: DaemonWorkspaceS2ScopeUnservedCode,
    message: string,
  ) {
    super(message);
    this.name = 'DaemonWorkspaceS2ScopeUnservedError';
  }
}

export type DaemonWorkspaceWorktreeErrorCode =
  | 'invalid_worktree_id'
  | 'worktree_unknown'
  | 'worktree_registry_unreadable';

export class DaemonWorkspaceWorktreeUnknownError extends Error {
  constructor(
    readonly code: DaemonWorkspaceWorktreeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'DaemonWorkspaceWorktreeUnknownError';
  }
}

export type DaemonWorkspacePathConfinementErrorCode =
  | 'invalid_data_root'
  | 'path_outside_root'
  | 'symbolic_link_escape'
  | 'invalid_path_segment';

/**
 * Raised when a resolved path would escape `dataRoot`, traverse a symlink, or
 * contain an unsafe segment. Messages never include raw host paths or link
 * targets.
 */
export class DaemonWorkspacePathConfinementError extends Error {
  constructor(
    readonly code: DaemonWorkspacePathConfinementErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'DaemonWorkspacePathConfinementError';
  }
}

/** The four S2 (4a-4 remainder) WorkspacePort members implemented for core-daemon. */
export type DaemonWorkspacePortS2Members = Pick<
  WorkspacePort,
  | 'getDataDir'
  | 'getWorktreeDir'
  | 'getWorktreeDataDir'
  | 'isWorkspaceWorktreeRecentlyRemoved'
>;

export interface DaemonWorkspaceLstatResult {
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
}

export interface DaemonWorkspacePortS2Options {
  /** Canonical absolute data root whose `<dataRoot>/workspaces/<id>/{workspace,worktrees}.json` files are read. */
  readonly dataRoot: string;
  /** Optional sync read-only file reader for W5 workspace/worktree records. */
  readonly readFileSync?: (filePath: string) => W5FileRead;
  /** Optional lstat probe used for symlink-escape confinement checks below `dataRoot`. */
  readonly lstatSync?: (path: string) => DaemonWorkspaceLstatResult;
}

const NO_FOLLOW_FLAG: number =
  'O_NOFOLLOW' in fsConstants ? fsConstants.O_NOFOLLOW : 0;
const RESERVED_WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
const MAX_PATH_SEGMENT_LENGTH = 255;

function errorCodeOf(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

function readNodeW5FileSync(filePath: string): W5FileRead {
  let fd: number | undefined;
  try {
    const linkStats = lstatSyncFromDisk(filePath);
    if (linkStats.isSymbolicLink() || !linkStats.isFile()) {
      return { state: 'unreadable' };
    }
    fd = openSync(filePath, fsConstants.O_RDONLY | NO_FOLLOW_FLAG);
    const stats = fstatSync(fd);
    if (!stats.isFile()) return { state: 'unreadable' };
    return { state: 'present', raw: readFileSyncFromDisk(fd, 'utf8') };
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return { state: 'absent' };
    return { state: 'unreadable' };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors after read completion.
      }
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function ownProperty(record: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key)
    ? record[key]
    : undefined;
}

function parseManifestSync(
  input: W5FileRead,
):
  | { authority: 'absent' | 'unreadable' }
  | { authority: 'ok'; document: Record<string, unknown> } {
  if (input.state !== 'present') return { authority: input.state };
  let parsed: unknown;
  try {
    parsed = JSON.parse(input.raw);
  } catch {
    return { authority: 'unreadable' };
  }
  // Never copy parsed keys into `{}` (which would invoke the `__proto__` setter).
  if (!isRecord(parsed) || ownProperty(parsed, 'version') !== 1) {
    return { authority: 'unreadable' };
  }
  return { authority: 'ok', document: parsed };
}

function assertValidDaemonWorkspaceId(workspaceId: string): void {
  if (
    !CoreWorkspaceRecordsWorkspaceIdSchema.safeParse(workspaceId).success ||
    RESERVED_WINDOWS_DEVICE_NAME.test(workspaceId)
  ) {
    throw new Error('W5 record workspace ID is invalid');
  }
}

const UNSERVED_SCOPE_MESSAGES: Record<
  (typeof CHAT_SCOPE_UNSERVED_CODES)[keyof typeof CHAT_SCOPE_UNSERVED_CODES],
  string
> = {
  bot_scope_unserved: 'Bot chat scopes are not served by the daemon.',
  code_review_scope_unserved:
    'Code review chat scopes are not served by the daemon.',
  cowork_scope_unserved: 'Cowork chat scopes are not served by the daemon.',
  plan_explore_scope_unserved:
    'Plan explore chat scopes are not served by the daemon.',
  workspace_scope_unverified:
    'Reserved app chat scopes are not served by the daemon.',
};

/**
 * The turn-time members (cwd, worktree data dir) serve worktree scopes only:
 * every other kind refuses typed, the Bot kind included, as Bot turns stay
 * unserved until CAN-9909 S5 (chat-targets.ts `classifyChatScopeProject`).
 */
function assertServedSentinel(projectId: string): void {
  const kind = classifyChatScopeProject(projectId);
  if (kind === 'workspace') return;
  const code = CHAT_SCOPE_UNSERVED_CODES[kind];
  throw new DaemonWorkspaceS2ScopeUnservedError(
    code,
    UNSERVED_SCOPE_MESSAGES[code],
  );
}

function assertValidWorktreeLookupId(worktreeId: string): void {
  if (
    typeof worktreeId !== 'string' ||
    worktreeId.length === 0 ||
    worktreeId.length > MAX_PATH_SEGMENT_LENGTH ||
    !isValidId(worktreeId) ||
    RESERVED_WINDOWS_DEVICE_NAME.test(worktreeId)
  ) {
    throw new DaemonWorkspaceWorktreeUnknownError(
      'invalid_worktree_id',
      'Worktree ID is invalid.',
    );
  }
}

function assertValidWorktreePathSegment(segment: string): void {
  if (
    segment.length === 0 ||
    segment.length > MAX_PATH_SEGMENT_LENGTH ||
    !isValidId(segment) ||
    RESERVED_WINDOWS_DEVICE_NAME.test(segment)
  ) {
    throw new DaemonWorkspacePathConfinementError(
      'invalid_path_segment',
      'Resolved worktree path segment is invalid.',
    );
  }
}

function assertStrictlyInside(rootDir: string, candidatePath: string): string {
  const resolvedRoot = resolve(rootDir);
  const resolvedCandidate = resolve(candidatePath);
  const rel = relative(resolvedRoot, resolvedCandidate);
  if (
    rel === '' ||
    rel === '.' ||
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    rel.startsWith('../') ||
    rel.startsWith('..\\') ||
    isAbsolute(rel)
  ) {
    throw new DaemonWorkspacePathConfinementError(
      'path_outside_root',
      'Resolved workspace path escapes data root.',
    );
  }
  return resolvedCandidate;
}

/**
 * Best-effort defense-in-depth symlink walk over existing components strictly
 * below `rootDir`. Stops at the first absent (`ENOENT`) component so paths that
 * have not been created yet still resolve lexically. Because these port members
 * return paths rather than open handles, callers performing file I/O under a
 * returned path must still open with `O_NOFOLLOW` / confined-handle checks to
 * prevent TOCTOU swaps.
 */
function assertNoSymlinkBelowRoot(
  rootDir: string,
  components: readonly string[],
  lstatFn: (path: string) => DaemonWorkspaceLstatResult,
): void {
  let current = rootDir;
  for (const component of components) {
    current = join(current, component);
    let stats: DaemonWorkspaceLstatResult;
    try {
      stats = lstatFn(current);
    } catch (error) {
      if (errorCodeOf(error) === 'ENOENT') return;
      throw new DaemonWorkspacePathConfinementError(
        'symbolic_link_escape',
        'Workspace path could not be verified under data root.',
      );
    }
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new DaemonWorkspacePathConfinementError(
        'symbolic_link_escape',
        'Workspace path traverses a symbolic link or non-directory under data root.',
      );
    }
  }
}

/**
 * Fail-closed workspace scope gate: only `single-repo` and `multi-repo`
 * workspaces with a clean `workspace.json` are served. Cowork, missing,
 * unreadable, or unknown-type manifests are refused with a typed error.
 */
function assertServedManifest(
  manifest:
    | { authority: 'absent' | 'unreadable' }
    | { authority: 'ok'; document: Record<string, unknown> },
): Record<string, unknown> {
  if (manifest.authority !== 'ok') {
    throw new DaemonWorkspaceS2ScopeUnservedError(
      'workspace_scope_unverified',
      'Workspace manifest could not be verified as a served workspace.',
    );
  }
  const type = ownProperty(manifest.document, 'type');
  if (type === 'single-repo' || type === 'multi-repo') {
    return manifest.document;
  }
  if (type === 'cowork') {
    throw new DaemonWorkspaceS2ScopeUnservedError(
      'cowork_scope_unserved',
      'Cowork chat scopes are not served by the daemon.',
    );
  }
  throw new DaemonWorkspaceS2ScopeUnservedError(
    'workspace_scope_unverified',
    'Workspace type is not served by the daemon.',
  );
}

function findRegisteredWorktreeRow(
  rows: readonly WorkspaceWorktreeReadRow[],
  worktreeId: string,
): WorkspaceWorktreeReadRow | undefined {
  const byUuid = rows.find((row) => worktreeIdOfRow(row) === worktreeId);
  if (byUuid !== undefined) return byUuid;
  // Saved pre-UUID references match explicit `storageKey` only, never `displayName`.
  const byStorageKey = rows.filter(
    (row) => row.storageKey !== undefined && row.storageKey === worktreeId,
  );
  return byStorageKey.length === 1 ? byStorageKey[0] : undefined;
}

/**
 * Builds the daemon implementations of the four S2 WorkspacePort members over
 * `options.dataRoot` and the W5 workspace/worktree records under it.
 *
 * Every path stays confined to `options.dataRoot` (with a best-effort symlink
 * walk below `dataRoot`; callers opening files must still enforce `O_NOFOLLOW`
 * / confined handles). `getWorktreeDir` and `getWorktreeDataDir` intentionally
 * fail closed for unserved scopes and any unregistered worktree absent from
 * `worktrees.json` (including in-flight creation before registration, with no
 * raw-id fallback). `isWorkspaceWorktreeRecentlyRemoved` never throws and fails
 * closed by returning `true` for unserved scopes, invalid IDs, symlink escapes,
 * unreadable registries, unregistered worktrees, or mismatched `createdAt`.
 *
 * Staged here for S0's composite daemon port installer (`chat-host-ports.ts`)
 * alongside S3 and S11a.
 */
export function createDaemonWorkspacePortS2Members(
  options: DaemonWorkspacePortS2Options,
): DaemonWorkspacePortS2Members {
  if (
    typeof options.dataRoot !== 'string' ||
    options.dataRoot.length === 0 ||
    options.dataRoot.includes('\0') ||
    !isAbsolute(options.dataRoot)
  ) {
    throw new DaemonWorkspacePathConfinementError(
      'invalid_data_root',
      'Daemon workspace dataRoot must be a non-empty absolute path.',
    );
  }
  const canonicalDataRoot = resolve(options.dataRoot);
  const { root: workspacesRoot } = w5CommitLogLocation(canonicalDataRoot);
  const readSync = options.readFileSync ?? readNodeW5FileSync;
  const lstatFn = options.lstatSync ?? lstatSyncFromDisk;

  function validateLookupInputs(workspaceId: string, worktreeId: string): void {
    assertServedSentinel(workspaceId);
    assertValidDaemonWorkspaceId(workspaceId);
    assertValidWorktreeLookupId(worktreeId);
  }

  function readServedManifestDocument(
    workspaceId: string,
  ): Record<string, unknown> {
    assertNoSymlinkBelowRoot(
      canonicalDataRoot,
      ['workspaces', workspaceId],
      lstatFn,
    );
    const manifestPath = w5ManifestImagePath(workspacesRoot, workspaceId);
    assertStrictlyInside(workspacesRoot, manifestPath);
    return assertServedManifest(parseManifestSync(readSync(manifestPath)));
  }

  function readRegisteredWorktreeRow(
    workspaceId: string,
    worktreeId: string,
  ): WorkspaceWorktreeReadRow {
    const worktreesPath = w5WorktreesImagePath(workspacesRoot, workspaceId);
    assertStrictlyInside(workspacesRoot, worktreesPath);
    const list = readWorktreeList(readSync(worktreesPath), workspaceId);
    if (list.authority === 'unreadable') {
      throw new DaemonWorkspaceWorktreeUnknownError(
        'worktree_registry_unreadable',
        'Workspace worktree registry is unreadable.',
      );
    }
    if (list.authority === 'absent') {
      throw new DaemonWorkspaceWorktreeUnknownError(
        'worktree_unknown',
        'Worktree is not registered in the workspace.',
      );
    }
    const row = findRegisteredWorktreeRow(list.worktrees, worktreeId);
    if (row === undefined) {
      throw new DaemonWorkspaceWorktreeUnknownError(
        'worktree_unknown',
        'Worktree is not registered in the workspace.',
      );
    }
    return row;
  }

  return {
    getDataDir(): string {
      return canonicalDataRoot;
    },

    getWorktreeDir(projectId, worktreeId): string {
      validateLookupInputs(projectId, worktreeId);
      const manifest = readServedManifestDocument(projectId);
      const row = readRegisteredWorktreeRow(projectId, worktreeId);
      const checkoutRoot = Object.prototype.hasOwnProperty.call(
        manifest,
        WORKTREE_CHECKOUT_ROOT_MANIFEST_KEY,
      )
        ? worktreeCheckoutRootOfManifest(manifest)
        : LEGACY_WORKTREE_CHECKOUTS_DIR;
      const checkoutName = worktreeCheckoutNameOfRow(row);
      assertValidWorktreePathSegment(checkoutName);
      const checkoutRootDir = assertStrictlyInside(
        canonicalDataRoot,
        join(workspacesRoot, projectId, checkoutRoot),
      );
      const worktreeDir = assertStrictlyInside(
        checkoutRootDir,
        join(checkoutRootDir, checkoutName),
      );
      assertStrictlyInside(canonicalDataRoot, worktreeDir);
      assertNoSymlinkBelowRoot(
        canonicalDataRoot,
        ['workspaces', projectId, checkoutRoot, checkoutName],
        lstatFn,
      );
      return worktreeDir;
    },

    getWorktreeDataDir(workspaceId, worktreeId): string {
      validateLookupInputs(workspaceId, worktreeId);
      readServedManifestDocument(workspaceId);
      const row = readRegisteredWorktreeRow(workspaceId, worktreeId);
      const storageKey = worktreeStorageKeyOfRow(row);
      assertValidWorktreePathSegment(storageKey);
      const roots = resolveWorktreeStoreRoots({
        dataRoot: canonicalDataRoot,
        workspaceId,
        chatRootKind: 'workspace',
      });
      const worktreeDataRootDir = assertStrictlyInside(
        canonicalDataRoot,
        join(workspacesRoot, workspaceId, 'worktree-data'),
      );
      const worktreeDataDir = assertStrictlyInside(
        worktreeDataRootDir,
        worktreeStorePath('worktree-data', roots, storageKey),
      );
      assertStrictlyInside(canonicalDataRoot, worktreeDataDir);
      assertNoSymlinkBelowRoot(
        canonicalDataRoot,
        ['workspaces', workspaceId, 'worktree-data', storageKey],
        lstatFn,
      );
      return worktreeDataDir;
    },

    isWorkspaceWorktreeRecentlyRemoved(workspaceId, worktreeId, createdAt) {
      // Non-throwing fail-closed predicate: any unserved scope, invalid ID,
      // confinement failure, unverified manifest, unreadable/absent registry,
      // missing row, or incarnation mismatch returns `true` so callers fall
      // through to the authoritative W5 list read instead of trusting a cache.
      try {
        validateLookupInputs(workspaceId, worktreeId);
        readServedManifestDocument(workspaceId);
        const worktreesPath = w5WorktreesImagePath(workspacesRoot, workspaceId);
        assertStrictlyInside(workspacesRoot, worktreesPath);
        const list = readWorktreeList(readSync(worktreesPath), workspaceId);
        if (list.authority !== 'ok') return true;
        const row = findRegisteredWorktreeRow(list.worktrees, worktreeId);
        if (row === undefined) return true;
        if (createdAt !== undefined && row.createdAt !== createdAt) return true;
        return false;
      } catch {
        return true;
      }
    },
  };
}

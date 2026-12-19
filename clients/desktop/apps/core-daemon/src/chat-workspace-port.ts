import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync as readFileSyncFromDisk,
  realpathSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import type {
  CodeReviewNamespaceQualificationFailure,
  WorkspacePort,
} from '@canopy/core-runtime/node/chat/host/workspace';
import {
  ChatScopePathEscapeError,
  createChatScopePaths,
  PLAN_EXPLORE_CHATS_DIR,
  planExploreManifestPath,
  validateChatWorktreeId,
  type ChatScopeRealPaths,
} from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import {
  worktreeIdForSavedReference,
  worktreeStorageKey,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { w5CommitLogLocation } from '@canopy/core-runtime/node/w5/commit-log/data-root';
import {
  readNodeW5File,
  type W5FileRead,
} from '@canopy/core-runtime/node/w5/file-store';
import {
  CoreWorkspaceRecordsWorkspaceIdSchema,
  createW5RecordImageReaders,
  w5ManifestImagePath,
} from '@canopy/core-runtime/node/w5/record-image-repositories';
import {
  CHAT_SCOPE_UNSERVED_CODES,
  chatScopeKindOfWorkspaceType,
  classifyChatScopeProject,
  isDaemonServedChatScopeKind,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  type DaemonServedChatScopeKind,
} from '@canopy/protocol/chat-targets';
import {
  readDaemonCodeReviewScope,
  type DaemonCodeReviewScope,
} from './chat-code-review-registry';
import {
  planExploreFenceRefusal,
  readDaemonPlanExploreScope,
  type DaemonPlanExploreScope,
} from './chat-plan-explore-registry';

/** Typed refusal codes for chat scopes the v1 daemon chat host does not serve (CAN-9199 Q2). */
export type DaemonWorkspaceScopeUnservedCode =
  | 'bot_scope_unserved'
  | 'code_review_scope_unserved'
  | 'cowork_scope_unserved'
  | 'plan_explore_scope_unserved'
  | 'standalone_alias_uncanonical'
  | 'workspace_scope_unverified';

const TRANSIENT_FS_ERROR_CODES = new Set([
  'EACCES',
  'EAGAIN',
  'EBUSY',
  'EIO',
  'EMFILE',
  'ENFILE',
  'EPERM',
]);

function isTransientFsError(error: unknown): boolean {
  const code: unknown =
    typeof error === 'object' && error !== null
      ? Reflect.get(error, 'code')
      : undefined;
  return typeof code === 'string' && TRANSIENT_FS_ERROR_CODES.has(code);
}

/**
 * Raised when workspace chat path confinement cannot be established because of
 * a transient filesystem error (for example `EACCES`/`EAGAIN`/`EBUSY`/`EIO`/
 * `EMFILE`/`ENFILE`/`EPERM`) rather than a symlink or out-of-root escape.
 * Callers still fail closed for the attempted operation while background
 * indexers can schedule a guarded retry.
 */
export class DaemonWorkspacePathTransientError extends Error {
  readonly fsCause: unknown;
  constructor(cause: unknown) {
    super(
      'Transient filesystem error while verifying workspace chat path confinement.',
    );
    this.name = 'DaemonWorkspacePathTransientError';
    this.fsCause = cause;
  }
}

export class DaemonWorkspaceScopeUnservedError extends Error {
  constructor(
    readonly code: DaemonWorkspaceScopeUnservedCode,
    message: string,
  ) {
    super(message);
    this.name = 'DaemonWorkspaceScopeUnservedError';
  }
}

/**
 * Fail-closed code-review namespace qualification result for the daemon:
 * always reports `reason: 'unresolved'` and never falls back to `dataRoot`.
 */
export class DaemonCodeReviewNamespaceUnqualifiedError
  extends Error
  implements CodeReviewNamespaceQualificationFailure
{
  readonly code = 'code_review_namespace_unqualified';
  readonly reason = 'unresolved' as const;
  readonly detail = 'code_review_scope_unserved';

  constructor() {
    super(
      'Code review namespace qualification is not served by the daemon (fail-closed).',
    );
    this.name = 'DaemonCodeReviewNamespaceUnqualifiedError';
  }
}

/**
 * The WorkspacePort members implemented for core-daemon: the five S3 (4a-5)
 * members and the S11a chat scope path family.
 */
export type DaemonWorkspacePortS3Members = Pick<
  WorkspacePort,
  | 'resolveChatTabsFilePath'
  | 'resolveChatArchivesFilePath'
  | 'resolveChatJournalFilePath'
  | 'resolveRegisteredChatWorktree'
  | 'noteCodeReviewNamespaceEffect'
  | 'ensureCodeReviewNamespaceQualification'
  | 'refreshWorkEntrySummaryStamp'
  | 'readWorkspaceWorktreesDetailed'
> &
  Required<Pick<WorkspacePort, 'chatScopeWithoutWorktreeRows'>>;

export interface DaemonWorkspacePortS3Options {
  /** Canonical data root whose W5 `<dataRoot>/workspaces/<id>/{workspace,worktrees}.json` files are read. */
  readonly dataRoot: string;
  /** Optional async read-only file reader (defaults to `readNodeW5File`). */
  readonly readFile?: (filePath: string) => Promise<W5FileRead>;
  /** Optional sync read-only file reader for the synchronous scope gate. */
  readonly readFileSync?: (filePath: string) => W5FileRead;
  /** Optional real-path reads for chat path root confinement (defaults to `node:fs`). */
  readonly realPaths?: ChatScopeRealPaths;
}

const nodeRealPaths: ChatScopeRealPaths = {
  realpath: (path) => realpathSync.native(path),
  isSymbolicLink: (path) =>
    lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false,
};

const NO_FOLLOW_FLAG: number =
  'O_NOFOLLOW' in fsConstants ? fsConstants.O_NOFOLLOW : 0;

export function readNodeW5FileSync(filePath: string): W5FileRead {
  let fd: number | undefined;
  try {
    const linkStats = lstatSync(filePath);
    if (linkStats.isSymbolicLink() || !linkStats.isFile()) {
      return { state: 'unreadable' };
    }
    fd = openSync(filePath, fsConstants.O_RDONLY | NO_FOLLOW_FLAG);
    const stats = fstatSync(fd);
    if (!stats.isFile()) return { state: 'unreadable' };
    return { state: 'present', raw: readFileSyncFromDisk(fd, 'utf8') };
  } catch (error) {
    const code: unknown =
      typeof error === 'object' && error !== null
        ? Reflect.get(error, 'code')
        : undefined;
    if (code === 'ENOENT') return { state: 'absent' };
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
  // The shared schema refuses Windows device names in both of its forms.
  if (!CoreWorkspaceRecordsWorkspaceIdSchema.safeParse(workspaceId).success) {
    throw new Error('W5 record workspace ID is invalid');
  }
}

const UNSERVED_SCOPE_MESSAGES: Record<
  DaemonWorkspaceScopeUnservedCode,
  string
> = {
  bot_scope_unserved: 'Bot chat scopes are not served by the daemon.',
  code_review_scope_unserved:
    'Code review chat scopes are not served by the daemon.',
  cowork_scope_unserved: 'Cowork chat scopes are not served by the daemon.',
  plan_explore_scope_unserved:
    'Plan explore chat scopes are not served by the daemon.',
  standalone_alias_uncanonical:
    'Standalone chat scopes are served by their cowork workspace scope only.',
  workspace_scope_unverified:
    'Reserved app chat scopes are not served by the daemon.',
};

/**
 * The served kind of a chat scope's project ID (chat-targets.ts
 * `DAEMON_SERVED_CHAT_SCOPE_KINDS`), or a typed refusal. A Bot is served only
 * by its exact canonical ID: a case alias refuses `bot_scope_unserved`.
 */
function assertServedSentinel(projectId: string): DaemonServedChatScopeKind {
  const kind = classifyChatScopeProject(projectId);
  if (isDaemonServedChatScopeKind(kind)) return kind;
  // CAN-9909 8a-H SC-2: the standalone sentinel aliases a cowork workspace's
  // `home` entry. Electron main canonicalises it before sending
  // (cowork-migration-map.ts); the daemon never reads the id-map, so the
  // alias refuses and no second key opens over the same file.
  const code =
    kind === 'standalone'
      ? 'standalone_alias_uncanonical'
      : CHAT_SCOPE_UNSERVED_CODES[kind];
  throw new DaemonWorkspaceScopeUnservedError(
    code,
    UNSERVED_SCOPE_MESSAGES[code],
  );
}

/**
 * A workspace-only member (W5 worktree rows): every other kind refuses with
 * its own kind's code (CAN-9909 8a-H SC-5a).
 */
function assertServedWorkspace(projectId: string): void {
  const kind = assertServedSentinel(projectId);
  if (kind === 'workspace') return;
  const code = CHAT_SCOPE_UNSERVED_CODES[kind];
  throw new DaemonWorkspaceScopeUnservedError(
    code,
    UNSERVED_SCOPE_MESSAGES[code],
  );
}

const CODE_REVIEW_REFUSALS: Record<
  Extract<DaemonCodeReviewScope, { served: false }>['reason'],
  string
> = {
  indexed:
    'Code review chats indexed as a user workspace are not served by the daemon.',
  unqualified:
    'Code review chats are not served by the daemon until their namespace is reconciled.',
  unregistered:
    'Code review chat scopes are served by the daemon only for a registered review.',
};

const PLAN_EXPLORE_REFUSALS: Record<
  Extract<DaemonPlanExploreScope, { served: false }>['reason'],
  string
> = {
  indexed:
    'Plan explore chats indexed as a user workspace are not served by the daemon.',
  unreadable:
    'Plan explore chats are not served by the daemon while their registry cannot be read.',
  unregistered:
    'Plan explore chat scopes are served by the daemon only for a registered plan.',
};

/**
 * Fail-closed workspace scope gate: only `single-repo` and `multi-repo`
 * workspaces with a clean `workspace.json` are served, and, for the chat path
 * members (`chatPaths`), a cowork workspace once its kind is listed in
 * `DAEMON_SERVED_CHAT_SCOPE_KINDS` (CAN-9909 8a-H SC-2). Missing, unreadable
 * or unknown-type manifests, and cowork for any other member, are refused
 * with a typed error.
 */
function assertServedManifest(
  manifest:
    | { authority: 'absent' | 'unreadable' }
    | { authority: 'ok'; document: Record<string, unknown> },
  chatPaths = false,
): void {
  if (manifest.authority !== 'ok') {
    throw new DaemonWorkspaceScopeUnservedError(
      'workspace_scope_unverified',
      'Workspace manifest could not be verified as a served workspace.',
    );
  }
  // Read `type` strictly as an own property so prototype-derived values cannot pass.
  const kind = chatScopeKindOfWorkspaceType(
    ownProperty(manifest.document, 'type'),
  );
  if (kind === 'workspace') return;
  if (kind === 'cowork') {
    if (chatPaths && isDaemonServedChatScopeKind(kind)) return;
    throw new DaemonWorkspaceScopeUnservedError(
      'cowork_scope_unserved',
      'Cowork chat scopes are not served by the daemon.',
    );
  }
  throw new DaemonWorkspaceScopeUnservedError(
    'workspace_scope_unverified',
    'Workspace type is not served by the daemon.',
  );
}

/**
 * Builds the daemon implementations of the S3 WorkspacePort members and the
 * chat scope path family. S0's composite daemon installer wires these into
 * the process's WorkspacePort.
 */
export function createDaemonWorkspacePortS3Members(
  options: DaemonWorkspacePortS3Options,
): DaemonWorkspacePortS3Members {
  const { root } = w5CommitLogLocation(options.dataRoot);
  const readers = createW5RecordImageReaders({
    root: () => root,
    store: { read: options.readFile ?? readNodeW5File },
  });
  const manifestReader = readers.manifest();
  const worktreeListReader = readers.worktrees((row) => row);
  const readSync = options.readFileSync ?? readNodeW5FileSync;

  /**
   * The synchronous served-scope gate: refuses unserved kinds, validates
   * the workspace id (shared W5 schema) and the worktree id (chat charset, no
   * traversal, no device names), and verifies a served W5 manifest, all
   * before any chat path is built. The path family validates again. A Bot
   * keeps no W5 manifest: its storage guard (chat-repository-port.ts) checks
   * the Bot in the daemon's own registry. A code review scope keeps none
   * either: Electron main's review registry must hold its key (CAN-9909 8a-H
   * SC-5a, chat-code-review-registry.ts).
   */
  const reviewScope = (
    scopeKey: string,
  ): Extract<DaemonCodeReviewScope, { served: true }> => {
    const scope = readDaemonCodeReviewScope(
      options.dataRoot,
      scopeKey,
      readSync,
    );
    if (scope.served) return scope;
    throw new DaemonWorkspaceScopeUnservedError(
      'code_review_scope_unserved',
      CODE_REVIEW_REFUSALS[scope.reason],
    );
  };
  // CAN-9908 G7: a plan explore scope keeps no W5 manifest either: main's
  // plan explore registry must hold its plan id (chat-plan-explore-registry.ts).
  const planScope = (
    planId: string,
  ): Extract<DaemonPlanExploreScope, { served: true }> => {
    const scope = readDaemonPlanExploreScope(
      options.dataRoot,
      planId,
      readSync,
    );
    if (scope.served) return scope;
    throw new DaemonWorkspaceScopeUnservedError(
      'plan_explore_scope_unserved',
      PLAN_EXPLORE_REFUSALS[scope.reason],
    );
  };
  // ...and its legacy files stay main's: the daemon may only delete its
  // `<data>/plan-explore-chats/{planId}.json`, never write it.
  const assertPlanExploreFence = (planId: string): void => {
    const refusal = runWithTransientPathTracking(() =>
      planExploreFenceRefusal(options.dataRoot, {
        tabs: paths.resolveChatTabsFilePath(
          PLAN_EXPLORE_CHAT_PROJECT_ID,
          planId,
        ),
        archives: paths.resolveChatArchivesFilePath(
          PLAN_EXPLORE_CHAT_PROJECT_ID,
          planId,
        ),
        journal: paths.resolveChatJournalFilePath(
          PLAN_EXPLORE_CHAT_PROJECT_ID,
          planId,
        ),
        manifest: planExploreManifestPath(options.dataRoot, planId),
      }),
    );
    if (refusal !== null)
      throw new DaemonWorkspaceScopeUnservedError(
        'plan_explore_scope_unserved',
        refusal,
      );
  };
  const assertServedChatScope = (
    projectId: string,
    worktreeId: string,
  ): DaemonServedChatScopeKind => {
    const kind = assertServedSentinel(projectId);
    assertValidDaemonWorkspaceId(projectId);
    validateChatWorktreeId(worktreeId);
    if (kind === 'bot') return kind;
    if (kind === 'code_review') {
      reviewScope(worktreeId);
      return kind;
    }
    if (kind === 'plan_explore') {
      planScope(worktreeId);
      assertPlanExploreFence(worktreeId);
      return kind;
    }
    const manifestPath = w5ManifestImagePath(root, projectId);
    assertServedManifest(parseManifestSync(readSync(manifestPath)), true);
    return kind;
  };

  const realPaths = options.realPaths ?? nodeRealPaths;
  let lastTransientRealpathError: unknown = undefined;
  const trackedRealPaths: ChatScopeRealPaths = {
    realpath: (path) => {
      try {
        return realPaths.realpath(path);
      } catch (error) {
        if (isTransientFsError(error)) {
          lastTransientRealpathError = error;
        }
        throw error;
      }
    },
    isSymbolicLink: (path) => {
      try {
        return realPaths.isSymbolicLink(path);
      } catch (error) {
        if (isTransientFsError(error)) {
          throw new DaemonWorkspacePathTransientError(error);
        }
        throw error;
      }
    },
  };

  const runWithTransientPathTracking = <T>(fn: () => T): T => {
    lastTransientRealpathError = undefined;
    try {
      return fn();
    } catch (error) {
      if (
        error instanceof ChatScopePathEscapeError &&
        lastTransientRealpathError !== undefined
      ) {
        throw new DaemonWorkspacePathTransientError(lastTransientRealpathError);
      }
      throw error;
    } finally {
      lastTransientRealpathError = undefined;
    }
  };

  const isWithin = (base: string, candidate: string): boolean => {
    const rel = relative(base, candidate);
    return !(
      rel === '..' ||
      rel.startsWith(`..${sep}`) ||
      rel.startsWith('../') ||
      rel.startsWith('..\\') ||
      isAbsolute(rel)
    );
  };

  const assertDerivedStoragePathsConfined = (
    tabsPath: string,
    projectId: string,
    kind: DaemonServedChatScopeKind,
  ): void => {
    const tabsParent = dirname(tabsPath);
    const workspaceRoot =
      basename(tabsParent) === 'chats' || kind === 'plan_explore'
        ? dirname(tabsParent)
        : tabsParent;
    // ChatStorageV2.fromLegacyPaths: a plan explore scope's store is
    // `<data>/chat-storage-v2/plan-explore-chats-{planId}` (CAN-9908 G7).
    const scopeId =
      kind === 'plan_explore'
        ? `${PLAN_EXPLORE_CHATS_DIR}-${basename(tabsPath, '.json')}`
        : basename(tabsPath, '.json');
    const workspacesDir = join(
      options.dataRoot,
      kind === 'bot' || kind === 'code_review'
        ? 'app-workspaces'
        : 'workspaces',
    );
    const pathsToCheck = [
      ...(kind === 'plan_explore'
        ? [tabsParent]
        : [workspacesDir, join(workspacesDir, projectId)]),
      join(workspaceRoot, 'chat-storage-v2'),
      join(workspaceRoot, 'chat-storage-v2', scopeId),
      join(workspaceRoot, 'chat-storage-manifests'),
      join(workspaceRoot, 'chat-storage-manifests', `${scopeId}.json`),
    ];
    for (const candidate of pathsToCheck) {
      if (trackedRealPaths.isSymbolicLink(candidate)) {
        throw new ChatScopePathEscapeError();
      }
    }
    let realWorkspaceRoot: string;
    try {
      realWorkspaceRoot = realPaths.realpath(workspaceRoot);
    } catch (error) {
      const code: unknown =
        typeof error === 'object' && error !== null
          ? Reflect.get(error, 'code')
          : undefined;
      if (code === 'ENOENT' || code === 'ENOTDIR') return;
      if (isTransientFsError(error)) {
        throw new DaemonWorkspacePathTransientError(error);
      }
      throw new ChatScopePathEscapeError();
    }
    for (const derived of [
      join(workspaceRoot, 'chat-storage-v2', scopeId),
      join(workspaceRoot, 'chat-storage-v2'),
      join(workspaceRoot, 'chat-storage-manifests', `${scopeId}.json`),
      join(workspaceRoot, 'chat-storage-manifests'),
    ]) {
      let resolved: string;
      try {
        resolved = realPaths.realpath(derived);
      } catch (error) {
        const code: unknown =
          typeof error === 'object' && error !== null
            ? Reflect.get(error, 'code')
            : undefined;
        if (code === 'ENOENT' || code === 'ENOTDIR') continue;
        if (isTransientFsError(error)) {
          throw new DaemonWorkspacePathTransientError(error);
        }
        throw new ChatScopePathEscapeError();
      }
      if (!isWithin(realWorkspaceRoot, resolved)) {
        throw new ChatScopePathEscapeError();
      }
    }
  };

  // Only served kinds reach these registries: single-repo, multi-repo and
  // cowork workspaces (a Work Entry with no W5 row keys as itself), and Bots
  // and code review by their canonical ID, whose chats live in their
  // app-managed folder as on the desktop (lib/paths.ts
  // `isAppManagedChatWorkspace`; an indexed review workspace was refused).
  // Every other sentinel, the standalone alias and app scopes were refused by
  // the gate.
  const paths = createChatScopePaths({
    dataRoot: () => options.dataRoot,
    realPaths: trackedRealPaths,
    registries: {
      isRegisteredWorkspace: (projectId) => {
        const kind = classifyChatScopeProject(projectId);
        return kind !== 'code_review' && kind !== 'plan_explore';
      },
      // main's `isAppManagedChatWorkspace`: a plan explore scope's archives
      // sit in its app-managed folder, its tabs in the data root.
      isAppManagedChatWorkspace: (workspaceId) => {
        const kind = classifyChatScopeProject(workspaceId);
        return (
          kind === 'bot' || kind === 'code_review' || kind === 'plan_explore'
        );
      },
      worktreeStorageKey: (workspaceId, worktreeId) =>
        worktreeStorageKey(workspaceId, worktreeId),
      // A cowork scope arrives canonical, `(coworkWorkspaceId, entry)`: the
      // gate refuses the standalone alias before the path family, so a cowork
      // id is its own (cowork-migration-map.ts stays Electron main's).
      coworkWorkspaceId: (workspaceId) => workspaceId,
      isWorkflowAssistantChatScope: () => false,
      // main's `getPlanExploreTargetSync`: the row, by its current id.
      planExploreTarget: (planId) => {
        const scope = planScope(planId);
        return {
          projectId: scope.projectId,
          worktreeId: worktreeIdForSavedReference(
            scope.projectId,
            scope.worktreeId,
          ),
        };
      },
      // main's `getCodeReviewTargetSync`: a live row only, by its current id.
      codeReviewTarget: (scopeKey) => {
        const scope = reviewScope(scopeKey);
        if (!scope.live) return null;
        return {
          projectId: scope.projectId,
          worktreeId: worktreeIdForSavedReference(
            scope.projectId,
            scope.worktreeId,
          ),
        };
      },
    },
  });

  return {
    resolveChatTabsFilePath(projectId, worktreeId) {
      const kind = assertServedChatScope(projectId, worktreeId);
      const tabsPath = runWithTransientPathTracking(() =>
        paths.resolveChatTabsFilePath(projectId, worktreeId),
      );
      assertDerivedStoragePathsConfined(tabsPath, projectId, kind);
      return tabsPath;
    },

    resolveChatArchivesFilePath(projectId, worktreeId) {
      assertServedChatScope(projectId, worktreeId);
      return runWithTransientPathTracking(() =>
        paths.resolveChatArchivesFilePath(projectId, worktreeId),
      );
    },

    resolveChatJournalFilePath(projectId, worktreeId) {
      assertServedChatScope(projectId, worktreeId);
      return runWithTransientPathTracking(() =>
        paths.resolveChatJournalFilePath(projectId, worktreeId),
      );
    },

    resolveRegisteredChatWorktree(projectId, worktreeId) {
      // worktreeId is validated here, before any caller uses it in a path.
      assertServedChatScope(projectId, worktreeId);
      return paths.resolveRegisteredChatWorktree(projectId, worktreeId);
    },

    noteCodeReviewNamespaceEffect(): void {
      // No-op: Electron main's guardrail. The served-scope gate refuses a
      // review scope until main's namespace reconciliation has finished.
    },

    // The daemon never qualifies the namespace itself (main does, at its
    // startup); the repository proceeds either way, behind the gate.
    ensureCodeReviewNamespaceQualification(): Promise<CodeReviewNamespaceQualificationFailure> {
      return Promise.resolve(new DaemonCodeReviewNamespaceUnqualifiedError());
    },

    refreshWorkEntrySummaryStamp(): Promise<void> {
      return Promise.reject(
        new DaemonWorkspaceScopeUnservedError(
          'cowork_scope_unserved',
          'Cowork work entry summary stamps are not served by the daemon.',
        ),
      );
    },

    // CAN-9909 8a-H SC-2: the repository's cowork test (Work Entries keep no
    // W5 row), from the same own-property manifest type the gate reads. The
    // daemon fills no shared workspace registry. SC-5a: a review key with a
    // live row in main's registry, as the gate reads it.
    chatScopeWithoutWorktreeRows(projectId, worktreeId) {
      const kind = classifyChatScopeProject(projectId);
      if (kind === 'code_review') {
        const scope = readDaemonCodeReviewScope(
          options.dataRoot,
          worktreeId,
          readSync,
        );
        return scope.served && scope.live ? 'code_review' : null;
      }
      if (kind !== 'workspace') return null;
      if (!CoreWorkspaceRecordsWorkspaceIdSchema.safeParse(projectId).success)
        return null;
      const manifest = parseManifestSync(
        readSync(w5ManifestImagePath(root, projectId)),
      );
      return manifest.authority === 'ok' &&
        chatScopeKindOfWorkspaceType(ownProperty(manifest.document, 'type')) ===
          'cowork'
        ? 'cowork'
        : null;
    },

    async readWorkspaceWorktreesDetailed(workspaceId) {
      assertServedWorkspace(workspaceId);
      assertValidDaemonWorkspaceId(workspaceId);
      assertServedManifest(await manifestReader.read(workspaceId));
      const read = await worktreeListReader.read(workspaceId);
      if (read.authority === 'ok') {
        // Zero-copy pass-through of W5 rows (CAN-9199 Q1).
        return {
          worktrees: read.worktrees,
          authority: read.complete ? 'ok' : 'partial',
        };
      }
      return { worktrees: [], authority: read.authority };
    },
  };
}

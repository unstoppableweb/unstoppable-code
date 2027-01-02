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
  WORKFLOW_ASSISTANT_CHAT_ROOT_NAME,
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
import { workflowScopeOpen } from './chat-host-workflow-scopes';
import { workspaceManifestType } from './workspace-manifest-type';

export type DaemonWorkspaceScopeUnservedCode =
  | 'bot_scope_unserved'
  | 'code_review_scope_unserved'
  | 'cowork_scope_unserved'
  | 'plan_explore_scope_unserved'
  | 'standalone_alias_uncanonical'
  | 'workspace_scope_unverified';

export type DaemonWorkspaceScopeUnservedReason =
  | DaemonWorkspaceScopeUnservedCode
  | 'workspace_manifest_unreadable';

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
    readonly reason: DaemonWorkspaceScopeUnservedReason = code,
  ) {
    super(message);
    this.name = 'DaemonWorkspaceScopeUnservedError';
  }
}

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
  readonly dataRoot: string;
  readonly readFile?: (filePath: string) => Promise<W5FileRead>;
  readonly readFileSync?: (filePath: string) => W5FileRead;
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
      } catch {}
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
  if (!isRecord(parsed) || ownProperty(parsed, 'version') !== 1) {
    return { authority: 'unreadable' };
  }
  return { authority: 'ok', document: parsed };
}

function assertValidDaemonWorkspaceId(workspaceId: string): void {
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

function assertServedSentinel(projectId: string): DaemonServedChatScopeKind {
  const kind = classifyChatScopeProject(projectId);
  if (isDaemonServedChatScopeKind(kind)) return kind;
  const code =
    kind === 'standalone'
      ? 'standalone_alias_uncanonical'
      : CHAT_SCOPE_UNSERVED_CODES[kind];
  throw new DaemonWorkspaceScopeUnservedError(
    code,
    UNSERVED_SCOPE_MESSAGES[code],
  );
}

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
      manifest.authority === 'unreadable'
        ? 'workspace_manifest_unreadable'
        : undefined,
    );
  }
  const kind = chatScopeKindOfWorkspaceType(
    workspaceManifestType(manifest.document),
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
  ): DaemonServedChatScopeKind | 'workflow_assistant' => {
    if (workflowScopeOpen({ projectId, worktreeId }))
      return 'workflow_assistant';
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
    kind: DaemonServedChatScopeKind | 'workflow_assistant',
  ): void => {
    const tabsParent = dirname(tabsPath);
    const workspaceRoot =
      basename(tabsParent) === 'chats' || kind === 'plan_explore'
        ? dirname(tabsParent)
        : tabsParent;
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
        : kind === 'workflow_assistant'
          ? [join(options.dataRoot, WORKFLOW_ASSISTANT_CHAT_ROOT_NAME)]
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

  const paths = createChatScopePaths({
    dataRoot: () => options.dataRoot,
    realPaths: trackedRealPaths,
    registries: {
      isRegisteredWorkspace: (projectId) => {
        const kind = classifyChatScopeProject(projectId);
        return kind !== 'code_review' && kind !== 'plan_explore';
      },
      isAppManagedChatWorkspace: (workspaceId) => {
        const kind = classifyChatScopeProject(workspaceId);
        return (
          kind === 'bot' || kind === 'code_review' || kind === 'plan_explore'
        );
      },
      worktreeStorageKey: (workspaceId, worktreeId) =>
        worktreeStorageKey(workspaceId, worktreeId),
      coworkWorkspaceId: (workspaceId) => workspaceId,
      isWorkflowAssistantChatScope: (projectId, worktreeId) =>
        workflowScopeOpen({ projectId, worktreeId }),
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
      assertServedChatScope(projectId, worktreeId);
      return paths.resolveRegisteredChatWorktree(projectId, worktreeId);
    },

    noteCodeReviewNamespaceEffect(): void {},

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
        return {
          worktrees: read.worktrees,
          authority: read.complete ? 'ok' : 'partial',
        };
      }
      return { worktrees: [], authority: read.authority };
    },
  };
}

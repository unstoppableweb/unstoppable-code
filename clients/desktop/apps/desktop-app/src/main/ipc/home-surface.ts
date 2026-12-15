import { usesExactWorktreeBaseCatalogue } from '../remote-control/host/bridge-window';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { IdentifierValidationError } from '../lib/identifier-validation-error';
import { assertWorkingDirectoryAvailable } from '@canopy/desktop-shared/node/lib/working-directory';
import { isWorktreeReadAvailable } from '../lib/worktree-read-availability';
import { subscribeWorkspaceTargetRemoval } from '../lib/workspace-target-exclusion';
import { basename } from 'node:path';
import {
  IPC_CHANNELS,
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  WORKSPACE_ROOT_REPO_ID,
  type ChatTabPluginSelections,
  type FileIndexResponse,
  type HomeBranchTargetsRequest,
  type HomeBranchTargetsResponse,
  type HomeDiscoverEnvironmentRequest,
  type HomeDiscoverEnvironmentResponse,
  type ConfigurationComposerAdvisorEnvironmentRequest,
  type ConfigurationComposerAdvisorEnvironmentResponse,
  type HomeDiscoveryTarget,
  type HomeFileIndexRequest,
  type HomeGetCoworkRootRequest,
  type WorktreeDiscovery,
} from '@canopy/desktop-shared/types';
import { getRemoteUrlStrict, isGitRepo } from '../lib/git';
import { resolveHomeBranchRepoPath } from '../lib/home-branch-repo';
import { buildFileGlobMatcher } from '../lib/file-glob-matcher';
import { buildFileIndex } from '../lib/file-system-listing';
import { getCoworkWorkspaceRootDir } from '../lib/paths';
import { readPreferencesFile } from '../lib/preferences-store';
import { chatSurfaceUsesGlobalPluginDefaults } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { getInheritedPluginDefaultsRevision } from '../plugins/plugin-defaults-revision';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import { ensureAppAdvisorHomeScaffold } from '../lib/app-advisor-workspace';
import { validateId, validateOptionalRepoId } from '../lib/validation';
import {
  isWorkspaceNotFoundError,
  readWorkspaceConfigForIpc,
  type WorkspaceReadIpcOptions,
} from './workspace-reads';
import {
  ensureRepoShadowInDaemon,
  readBaselineFileIndexInDaemon,
  resolveWorkspaceReferenceRepoPath,
} from '../lib/workspace-reference-repo';
import { buildFileIndexes } from '../services/files-service';
import { listHomeBranchTargets } from '../canopy-runtime/worker-git-dispatch';
import type { DaemonGitRoute } from '../canopy-runtime/daemon-git-route';
import type { WorkerGitDispatcher } from '../canopy-runtime/worker-git-adapter';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import type { DaemonFilesRouteRequest } from '../canopy-runtime/daemon-files-route';
import type { DesktopIpcCallerResolver } from './file-tree';
import { registerIpcHandler } from './register';
import { runProviderDiscovery } from './worktree-discovery';
import { guardBotEntry } from '../bots/bot-entry-guard';
import { CanopyOperationError } from '@canopy/core-runtime';
import { remoteBridgeOfCaller } from '../canopy-runtime/desktop-ipc-caller';
import { isDaemonRoutableWindowSender } from '../canopy-runtime/daemon-routable-caller';
import { isWritableScope, READ_ONLY_SCOPE_ERROR } from '../lib/read-only-scope';
import {
  MUTATION_FENCE_RESERVED_WORKSPACE_IDS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';

const HOME_DISCOVERY_CACHE_TTL_MS = 5 * 60 * 1000;
const discoveryCache = new Map<
  string,
  { at: number; discovery: WorktreeDiscovery }
>();

function discoveryPluginSelectionsCacheKey(
  selections: ChatTabPluginSelections | undefined,
): string {
  return selections ? JSON.stringify(selections) : 'default';
}

function sweepExpiredDiscoveryCache(now: number): void {
  discoveryCache.forEach((entry, key) => {
    if (now - entry.at >= HOME_DISCOVERY_CACHE_TTL_MS) {
      discoveryCache.delete(key);
    }
  });
}

/**
 * True when `repoId` scopes a multi-repo target to a child repo rather than
 * the workspace root (`undefined` and the `WORKSPACE_ROOT_REPO_ID` sentinel
 * both mean "project root").
 */
function isChildRepoScope(repoId: string | undefined): repoId is string {
  return repoId !== undefined && repoId !== WORKSPACE_ROOT_REPO_ID;
}

/**
 * Resolves a baseline target's child-repo scope to that repo's local repo
 * path, or `null` when the workspace has no such child repo.
 */
async function resolveBaselineChildRepoPath(
  workspaceId: string,
  repoId: string,
  workspaceRead?: WorkspaceReadIpcOptions,
): Promise<string | null> {
  let config: Awaited<ReturnType<typeof readWorkspaceConfigForIpc>>;
  try {
    config = await readWorkspaceConfigForIpc(
      workspaceId,
      'ipc-home-surface',
      workspaceRead,
    );
  } catch (error) {
    if (isWorkspaceNotFoundError(error)) return null;
    throw error;
  }
  if (config.type !== 'multi-repo') {
    return null;
  }
  const repo = config.repos.find((candidate) => candidate.id === repoId);
  return repo ? repo.repoPath : null;
}

async function resolveLocalOnlyBaselinePath(
  repoPath: string,
): Promise<string | null> {
  const canonicalRepoPath = await resolveWorkspaceReferenceRepoPath(repoPath);
  let remoteUrl: string | null;
  try {
    remoteUrl = await getRemoteUrlStrict(canonicalRepoPath);
  } catch (error) {
    if (!(await isGitRepo(canonicalRepoPath))) {
      return null;
    }
    throw error;
  }
  if (remoteUrl !== null || !(await isGitRepo(canonicalRepoPath))) {
    return null;
  }
  return canonicalRepoPath;
}

/**
 * Resolve the working directory a Home-surface discovery should run in.
 *
 * - `worktree` targets resolve to the worktree checkout (optionally scoped to
 *   a child repo). Unlike the worktree discovery handler, this path has no
 *   App Advisor special case — Home targets are always real workspaces.
 * - `cowork` targets resolve to the cowork root (attached external folder or
 *   managed home).
 * - `baseline` targets resolve to the workspace's repo shadow checkout — the
 *   source repo's shadow for the workspace-root scope, or the selected child
 *   repo's own shadow when `target.repoId` names one. Local-only repositories
 *   without an origin use their canonical live checkout because they have no
 *   remote default branch to mirror. Returns `null` when the scope has no
 *   canonical repo (non-source multi-repo root, unknown child).
 */
export async function resolveHomeDiscoveryCwd(
  workspaceId: string,
  target: HomeDiscoveryTarget,
  workspaceRead?: WorkspaceReadIpcOptions,
  senderId?: number,
): Promise<string | null> {
  await guardBotEntry(workspaceId);
  if (target.kind === 'worktree') {
    return resolveWorktreeCwd(workspaceId, target.worktreeId, target.repoId);
  }
  if (target.kind === 'cowork') {
    return getCoworkWorkspaceRootDir(workspaceId);
  }
  const repoPath = isChildRepoScope(target.repoId)
    ? await resolveBaselineChildRepoPath(
        workspaceId,
        target.repoId,
        workspaceRead,
      )
    : await resolveHomeBranchRepoPath(workspaceId);
  if (!repoPath) {
    return null;
  }
  const localOnlyPath = await resolveLocalOnlyBaselinePath(repoPath);
  if (localOnlyPath) {
    return localOnlyPath;
  }
  admitShadowLeg(workspaceRead?.caller, senderId, workspaceId);
  // The daemon owns the shadow and its discovery policy: a cached missing
  // default branch is retried once only when the remote answers a HEAD.
  const shadow = await ensureRepoShadowInDaemon(
    isChildRepoScope(target.repoId)
      ? { workspaceId, repoId: target.repoId }
      : { workspaceId },
    'discovery',
  );
  return shadow.outcome === 'ready' ? shadow.checkoutPath : null;
}

const HOME_DISCOVERY_WORKTREE_ID = '__home__';

/**
 * CAN-9912 G2b: who may have main send a Home baseline's shadow on its own
 * session. Only main's window for this exact IPC sender, or a paired
 * controller's bridge bound to it, is admitted; read-only and fence-reserved
 * projects are refused. A refusal sends nothing, and nothing runs in process.
 */
function admitShadowLeg(
  caller: CanopyCallerDescriptor | undefined,
  senderId: number | undefined,
  workspaceId: string,
): void {
  const bridge = caller && remoteBridgeOfCaller(caller);
  if (
    caller === undefined ||
    senderId === undefined ||
    !(bridge
      ? bridge.bridgeId === senderId
      : isDaemonRoutableWindowSender(caller, senderId))
  )
    throw shadowRefusal(
      'permission_denied',
      "This baseline can't be read from here.",
    );
  if (!isWritableScope(workspaceId))
    throw shadowRefusal('failed_precondition', READ_ONLY_SCOPE_ERROR, {
      reason: 'read-only-scope',
    });
  if (MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(workspaceId))
    throw shadowRefusal(
      'invalid_argument',
      `Project ${workspaceId} has no baseline.`,
    );
}

function shadowRefusal(
  kind: 'permission_denied' | 'failed_precondition' | 'invalid_argument',
  message: string,
  details?: { reason: string },
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    message,
    ...(details && { details }),
    retry: { kind: 'never' },
  });
}

export async function handleHomeDiscoverEnvironment(
  request: HomeDiscoverEnvironmentRequest,
  workspaceRead?: WorkspaceReadIpcOptions,
  senderId?: number,
): Promise<HomeDiscoverEnvironmentResponse> {
  if (
    !request?.target ||
    (request.target.kind !== 'worktree' &&
      request.target.kind !== 'cowork' &&
      request.target.kind !== 'baseline')
  )
    throw classifyError(
      new Error('Expected a Home discovery target.'),
      'input.not_accepted',
    );
  try {
    validateId(request.workspaceId, 'workspaceId');
    if (request.target.kind === 'worktree')
      validateId(request.target.worktreeId, 'worktreeId');
    if (request.target.kind !== 'cowork')
      validateOptionalRepoId(request.target.repoId, 'repoId');
  } catch (error) {
    if (error instanceof IdentifierValidationError)
      throw classifyError(error, 'input.not_accepted');
    throw error;
  }
  const cwd = await resolveHomeDiscoveryCwd(
    request.workspaceId,
    request.target,
    workspaceRead,
    senderId,
  );
  if (!cwd) {
    return { discovery: null };
  }
  const target = request.target;
  const canDiscover = async (): Promise<boolean> => {
    if (target.kind === 'worktree')
      return isWorktreeReadAvailable(
        request.workspaceId,
        target.worktreeId,
        cwd,
      );
    try {
      await assertWorkingDirectoryAvailable(cwd);
      return true;
    } catch {
      return false;
    }
  };
  // Refusals must neither read nor populate the discovery cache.
  if (!(await canDiscover())) return { discovery: null };
  const providerType = request.providerType ?? 'claude';
  // The result depends on the inherited default-plugin layers (global and
  // this workspace's defaults), so the cache key includes their revision — a
  // defaults change invalidates cached discovery immediately instead of
  // serving stale results for the TTL.
  const cacheKey = `${cwd}::${providerType}::${discoveryPluginSelectionsCacheKey(
    request.pluginSelections,
  )}::d${String(
    getInheritedPluginDefaultsRevision({
      projectId: request.workspaceId,
      worktreeId: HOME_DISCOVERY_WORKTREE_ID,
    }),
  )}`;
  // A forced request skips the cache read entirely and re-runs discovery,
  // then overwrites the stale entry below.
  if (!request.force) {
    const cached = discoveryCache.get(cacheKey);
    if (cached && Date.now() - cached.at < HOME_DISCOVERY_CACHE_TTL_MS) {
      return { discovery: cached.discovery };
    }
  }
  const ac = new AbortController();
  const unsubscribe =
    target.kind === 'worktree'
      ? subscribeWorkspaceTargetRemoval((projectId, worktreeId) => {
          if (
            projectId === request.workspaceId &&
            worktreeId === target.worktreeId
          )
            ac.abort();
        })
      : (): void => {};
  const discovery = await runProviderDiscovery({
    cwd,
    providerType,
    projectId: request.workspaceId,
    worktreeId: HOME_DISCOVERY_WORKTREE_ID,
    chatId: '__home_discovery__',
    pluginSelections: request.pluginSelections,
    // workspaceId is always a real workspace here (Home composes ordinary
    // worktree/cowork chats), but route through the shared predicate anyway
    // so this site can never drift from session eligibility.
    applyGlobalDefaults: chatSurfaceUsesGlobalPluginDefaults(
      request.workspaceId,
    ),
    // The draft is seeded from the workspace defaults; one the user unchecked
    // stays off, as it does for the chat the draft creates.
    draftPluginSelections: true,
    strictEmptyMcpConfig: request.target.kind === 'baseline',
    safeProjectDiscovery: request.target.kind === 'baseline',
    signal: ac.signal,
    canDiscover,
  }).finally(unsubscribe);
  if (!discovery || ac.signal.aborted || !(await canDiscover()))
    return { discovery: null };
  const discoveredAt = Date.now();
  // Revisioned keys prevent stale reads after a global-defaults edit. Sweep
  // expired generations on every write so those revisions cannot turn this
  // process-lifetime cache into an unbounded accumulator.
  sweepExpiredDiscoveryCache(discoveredAt);
  discoveryCache.set(cacheKey, { at: discoveredAt, discovery });
  return { discovery };
}

function handleGetCoworkRoot(request: HomeGetCoworkRootRequest): string {
  validateId(request.workspaceId, 'workspaceId');
  return getCoworkWorkspaceRootDir(request.workspaceId);
}

async function buildCoworkFileIndex(
  workspaceId: string,
): Promise<FileIndexResponse> {
  const root = getCoworkWorkspaceRootDir(workspaceId);
  const preferences = await readPreferencesFile();
  const globMatcher = buildFileGlobMatcher(preferences.fileIndexing);
  const files = await buildFileIndex(root, { gitAware: false, globMatcher });
  return {
    repos: [
      {
        repoId: 'cowork',
        repoName: basename(root),
        absolutePath: root,
        rootKind: 'standalone',
        files,
      },
    ],
  };
}

/**
 * `home:file-index` (CAN-9912 G3). A worktree is `file-index:get`'s own
 * walk, scoped to a child repo before the cap; a baseline is the daemon's
 * `core.workspace.baselineFileIndex.get`, admitted here first. Neither walks
 * in main. The cowork folder's single uncapped root stays in main.
 */
export async function handleHomeFileIndex(
  request: HomeFileIndexRequest,
  route: {
    dispatcher: Pick<DesktopCanopyDispatcher, 'queryFileIndexForLegacyIpc'>;
    caller: CanopyCallerDescriptor;
    sender: DaemonFilesRouteRequest['sender'];
  },
  senderId?: number,
): Promise<FileIndexResponse> {
  validateId(request.workspaceId, 'workspaceId');
  if (request.target.kind !== 'cowork') {
    validateOptionalRepoId(request.target.repoId, 'repoId');
  }
  if (request.target.kind === 'worktree') {
    validateId(request.target.worktreeId, 'worktreeId');
    return route.dispatcher.queryFileIndexForLegacyIpc(
      { projectId: request.workspaceId, worktreeId: request.target.worktreeId },
      { caller: route.caller },
      { sender: route.sender },
      isChildRepoScope(request.target.repoId)
        ? request.target.repoId
        : undefined,
    );
  }
  if (request.target.kind === 'cowork') {
    return buildCoworkFileIndex(request.workspaceId);
  }
  await guardBotEntry(request.workspaceId);
  admitShadowLeg(route.caller, senderId, request.workspaceId);
  return readBaselineFileIndexInDaemon(
    request.workspaceId,
    request.target.repoId,
    request.force === true,
  );
}

export async function handleConfigurationComposerAdvisorEnvironment(
  request: Omit<
    ConfigurationComposerAdvisorEnvironmentRequest,
    'providerType'
  > & {
    providerType?: unknown;
  },
): Promise<ConfigurationComposerAdvisorEnvironmentResponse> {
  if (
    !request ||
    (request.providerType !== undefined &&
      request.providerType !== 'claude' &&
      request.providerType !== 'codex')
  ) {
    throw new Error('Unsupported App Advisor discovery provider.');
  }
  await ensureAppAdvisorHomeScaffold();
  const cwd = resolveWorktreeCwd(
    APP_ADVISOR_PROJECT_ID,
    APP_ADVISOR_WORKTREE_ID,
  );
  const [discovery, index] = await Promise.all([
    request.providerType
      ? runProviderDiscovery({
          cwd,
          providerType: request.providerType,
          projectId: APP_ADVISOR_PROJECT_ID,
          worktreeId: APP_ADVISOR_WORKTREE_ID,
          chatId: '__configuration_composer_discovery__',
          pluginSelections: request.pluginSelections,
          applyGlobalDefaults: chatSurfaceUsesGlobalPluginDefaults(
            APP_ADVISOR_PROJECT_ID,
          ),
          signal: new AbortController().signal,
        })
      : Promise.resolve(null),
    buildFileIndexes({
      projectId: APP_ADVISOR_PROJECT_ID,
      worktreeId: APP_ADVISOR_WORKTREE_ID,
    }),
  ]);
  return {
    discovery,
    repos: index.repos.filter((repo) => repo.rootKind !== 'attachments'),
  };
}

export function registerHomeSurfaceHandlers(runtime: {
  dispatcher: WorkerGitDispatcher &
    Pick<DesktopCanopyDispatcher, 'queryFileIndexForLegacyIpc'>;
  resolveCaller: DesktopIpcCallerResolver;
  daemonGitRoute?: () => DaemonGitRoute;
}): void {
  registerIpcHandler<
    [ConfigurationComposerAdvisorEnvironmentRequest],
    ConfigurationComposerAdvisorEnvironmentResponse
  >(IPC_CHANNELS.configurationComposerAdvisorEnvironment, (_event, request) =>
    handleConfigurationComposerAdvisorEnvironment(request),
  );
  // ---- Branch targets (worker.git.branch.list) ----
  registerIpcHandler<[HomeBranchTargetsRequest], HomeBranchTargetsResponse>(
    IPC_CHANNELS.homeListBranchTargets,
    (event, request) =>
      listHomeBranchTargets(
        runtime.dispatcher,
        runtime.resolveCaller(event),
        request,
        runtime.daemonGitRoute
          ? { route: runtime.daemonGitRoute(), sender: event.sender }
          : undefined,
        usesExactWorktreeBaseCatalogue(event.sender),
      ),
  );
  registerIpcHandler<
    [HomeDiscoverEnvironmentRequest],
    HomeDiscoverEnvironmentResponse
  >(IPC_CHANNELS.homeDiscoverEnvironment, (event, request) =>
    handleHomeDiscoverEnvironment(
      request,
      { dispatcher: runtime.dispatcher, caller: runtime.resolveCaller(event) },
      event.sender.id,
    ),
  );
  registerIpcHandler<[HomeGetCoworkRootRequest], string>(
    IPC_CHANNELS.homeGetCoworkRoot,
    (_event, request) => handleGetCoworkRoot(request),
  );
  registerIpcHandler<[HomeFileIndexRequest], FileIndexResponse>(
    IPC_CHANNELS.homeFileIndex,
    (event, request) =>
      handleHomeFileIndex(
        request,
        {
          dispatcher: runtime.dispatcher,
          caller: runtime.resolveCaller(event),
          sender: event.sender,
        },
        event.sender.id,
      ),
  );
}

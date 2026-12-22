import { usesExactWorktreeBaseCatalogue } from '../remote-control/host/bridge-window';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { IdentifierValidationError } from '../lib/identifier-validation-error';
import {
  IPC_CHANNELS,
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  WORKSPACE_ROOT_REPO_ID,
  type FileIndexResponse,
  type HomeBranchTargetsRequest,
  type HomeBranchTargetsResponse,
  type HomeDiscoverEnvironmentRequest,
  type HomeDiscoverEnvironmentResponse,
  type ConfigurationComposerAdvisorEnvironmentRequest,
  type ConfigurationComposerAdvisorEnvironmentResponse,
  type HomeFileIndexRequest,
  type HomeGetCoworkRootRequest,
} from '@canopy/desktop-shared/types';
import { getCoworkWorkspaceRootDir } from '../lib/paths';
import { chatSurfaceUsesGlobalPluginDefaults } from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import {
  isWorkspaceTargetRemovalPending,
  subscribeWorkspaceTargetRemoval,
} from '../lib/workspace-target-exclusion';

/** The configuration composer's discovery scope: no chat of this id exists. */
export const CONFIGURATION_COMPOSER_DISCOVERY_CHAT_ID =
  'configuration-composer-discovery';
import { ensureAppAdvisorHomeScaffold } from '../lib/app-advisor-workspace';
import { validateId, validateOptionalRepoId } from '../lib/validation';
import type { WorkspaceReadIpcOptions } from './workspace-reads';
import {
  discoverHomeEnvironmentInDaemon,
  readBaselineFileIndexInDaemon,
  readCoworkFileIndexInDaemon,
} from '../lib/workspace-reference-repo';
import { readAppAdvisorFileIndexInDaemon } from '../lib/daemon-app-advisor-route';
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

/**
 * True when `repoId` scopes a multi-repo target to a child repo rather than
 * the workspace root (`undefined` and the `WORKSPACE_ROOT_REPO_ID` sentinel
 * both mean "project root").
 */
function isChildRepoScope(repoId: string | undefined): repoId is string {
  return repoId !== undefined && repoId !== WORKSPACE_ROOT_REPO_ID;
}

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

/**
 * `home:discover-environment` (CAN-9912): keeps only input validation and the
 * native Electron window/bridge admission gate for baseline targets in main,
 * then delegates target resolution, 5-minute TTL caching, baseline shadow
 * ensure, and Claude/Codex provider discovery to core-daemon
 * (`core.workspace.homeEnvironment.discover`). Nothing spawns or caches in
 * Electron main.
 */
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
  if (request.target.kind === 'baseline') {
    await guardBotEntry(request.workspaceId);
    admitShadowLeg(workspaceRead?.caller, senderId, request.workspaceId);
  }
  // Main owns worktree removal: a retiring target is never sent, and its
  // removal aborts the daemon request (and with it the provider) mid-run.
  const target = request.target;
  if (
    target.kind === 'worktree' &&
    isWorkspaceTargetRemovalPending(request.workspaceId, target.worktreeId)
  )
    return { discovery: null };
  const controller = new AbortController();
  const unsubscribe =
    target.kind === 'worktree'
      ? subscribeWorkspaceTargetRemoval((projectId, worktreeId) => {
          if (
            projectId === request.workspaceId &&
            worktreeId === target.worktreeId
          )
            controller.abort();
        })
      : (): void => {};
  try {
    const result = await discoverHomeEnvironmentInDaemon(
      {
        workspaceId: request.workspaceId,
        target,
        ...(request.providerType !== undefined && {
          providerType: request.providerType,
        }),
        ...(request.pluginSelections !== undefined && {
          pluginSelections: request.pluginSelections,
        }),
        ...(request.force !== undefined && { force: request.force }),
      },
      controller.signal,
    );
    return controller.signal.aborted ? { discovery: null } : result;
  } catch (error) {
    if (controller.signal.aborted) return { discovery: null };
    throw error;
  } finally {
    unsubscribe();
  }
}

function handleGetCoworkRoot(request: HomeGetCoworkRootRequest): string {
  validateId(request.workspaceId, 'workspaceId');
  return getCoworkWorkspaceRootDir(request.workspaceId);
}

/**
 * `home:file-index` (CAN-9912 G3). A worktree is `file-index:get`'s own
 * walk, scoped to a child repo before the cap; a baseline is the daemon's
 * `core.workspace.baselineFileIndex.get`, admitted here first; the cowork
 * folder is `core.workspace.coworkFileIndex.get` (Ruling 08:25). None walks
 * in main.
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
    return readCoworkFileIndexInDaemon(request.workspaceId);
  }
  await guardBotEntry(request.workspaceId);
  admitShadowLeg(route.caller, senderId, request.workspaceId);
  return readBaselineFileIndexInDaemon(
    request.workspaceId,
    request.target.repoId,
    request.force === true,
  );
}

/**
 * `configuration-composer:advisor-environment` (CAN-9909): the Orchestrator
 * configuration composer's environment, served by core-daemon on every
 * desktop platform. The home scaffold (`core.appAdvisor.instructions.scaffold`),
 * provider discovery with the advisor's effective plugin selections
 * (`core.workspace.worktreeEnvironment.discover`) and the home's file index
 * (`core.appAdvisor.fileIndex.get`) all run there; main only validates the
 * request and joins the two answers. Nothing walks or spawns in main.
 */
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
  const [discovery, repos] = await Promise.all([
    request.providerType
      ? runProviderDiscovery({
          cwd,
          providerType: request.providerType,
          projectId: APP_ADVISOR_PROJECT_ID,
          worktreeId: APP_ADVISOR_WORKTREE_ID,
          // A valid id (lowercase alphanumeric and hyphens): the daemon
          // validates every chat id it is sent.
          chatId: CONFIGURATION_COMPOSER_DISCOVERY_CHAT_ID,
          pluginSelections: request.pluginSelections,
          applyGlobalDefaults: chatSurfaceUsesGlobalPluginDefaults(
            APP_ADVISOR_PROJECT_ID,
          ),
          signal: new AbortController().signal,
        })
      : Promise.resolve(null),
    readAppAdvisorFileIndexInDaemon(),
  ]);
  return { discovery, repos };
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

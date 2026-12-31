import {
  MUTATION_FENCE_RESERVED_WORKSPACE_IDS,
  WORKER_GIT_GRANTS,
  type CoreWorkspaceHomeEnvironmentDiscoverParams,
  type CoreWorkspaceHomeEnvironmentDiscoverResult,
  type CoreWorkspaceHomeEnvironmentDiscovery,
  type CoreWorkspaceWorktreeEnvironmentDiscoverParams,
  type CoreWorkspaceWorktreeEnvironmentDiscoverResult,
  type WorkerGitRepoShadowEnsureResult,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_PROJECT_ID,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import { isDesktopPeerCaller } from '../../runtime/dispatch-tag-scope';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import { isValidId } from '../identifiers';
import type { WorkspaceConfigFile } from './workspace-config-types';

export const HOME_DISCOVERY_CACHE_TTL_MS = 5 * 60 * 1000;
const HOME_DISCOVERY_CACHE_MAX_ENTRIES = 256;
const HOME_DISCOVERY_WORKTREE_ID = '__home__';
const HOME_DISCOVERY_CHAT_ID = '__home_discovery__';
const WORKTREE_DISCOVERY_DEFAULT_CHAT_ID = '__discovery__';

export type HomeDiscoveryProviderType = 'claude' | 'codex' | 'ollama';

export interface HomeProviderDiscoveryRequest {
  readonly cwd: string;
  readonly providerType: HomeDiscoveryProviderType;
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly pluginSelections?: CoreWorkspaceHomeEnvironmentDiscoverParams['pluginSelections'];
  /**
   * How the effective selections layer over `pluginSelections`: a Home
   * `draft` for a chat not created yet, an existing `chat`'s own tombstones
   * and stamp, or a worktree-level `scope` naming no chat.
   */
  readonly selectionMode: 'draft' | 'chat' | 'scope';
  readonly strictEmptyMcpConfig: boolean;
  readonly safeProjectDiscovery: boolean;
  /** The request's own lifetime, linked to worktree removal. */
  readonly signal: AbortSignal;
  /**
   * The admitted request's context (caller, forwarded environment): a
   * provider preparation runs under it, never under a minted caller.
   */
  readonly context: CanopyHandlerContext;
  readonly canDiscover: () => Promise<boolean>;
}

export interface HomeEnvironmentDiscoveryPorts {
  readonly guardBotEntry: (workspaceId: string) => Promise<void>;
  /** Runs only after the request's desktop-peer admission, under its context. */
  readonly ensureAppAdvisorHomeScaffold: (
    context: CanopyHandlerContext,
  ) => Promise<void>;
  readonly resolveBotWorktreeCwd: (
    workspaceId: string,
    worktreeId: string,
  ) => Promise<string | null>;
  readonly resolveWorktreeCwd: (
    workspaceId: string,
    worktreeId: string,
    repoId?: string,
  ) => Promise<string | null>;
  readonly isWorktreeAvailable: (
    workspaceId: string,
    worktreeId: string,
    cwd: string,
  ) => Promise<boolean>;
  readonly subscribeWorktreeRemoval?: (
    workspaceId: string,
    worktreeId: string,
    onRemove: () => void,
  ) => () => void;
  readonly resolveCoworkRoot: (workspaceId: string) => Promise<string>;
  readonly resolveBaselineConfig: (
    workspaceId: string,
  ) => Promise<Pick<
    WorkspaceConfigFile,
    'type' | 'repoPath' | 'sourceRepoPath' | 'repos'
  > | null>;
  readonly referenceRoot: (configuredPath: string) => Promise<string>;
  readonly probeOrigin: (
    scope: { workspaceId: string; repoId?: string },
    context: CanopyHandlerContext,
  ) => Promise<'present' | 'absent' | 'notRepository'>;
  readonly ensureShadow: (
    scope: { workspaceId: string; repoId?: string },
    context: CanopyHandlerContext,
  ) => Promise<WorkerGitRepoShadowEnsureResult>;
  readonly checkWorkingDirectory: (cwd: string) => Promise<boolean>;
  readonly computeDefaultsRevision: (
    workspaceId: string,
    signal: AbortSignal,
  ) => Promise<string>;
  readonly discoverProvider: (
    request: HomeProviderDiscoveryRequest,
  ) => Promise<CoreWorkspaceHomeEnvironmentDiscovery | null>;
  readonly now?: () => number;
}

function invalid(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    message,
    retry: { kind: 'never' },
  });
}

function requireDesktopPeer(context: CanopyHandlerContext): void {
  if (!isDesktopPeerCaller(context.caller)) {
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message:
        'Environment discovery is restricted to the launching desktop peer.',
      retry: { kind: 'never' },
    });
  }
}

function assertGitWriter(context: CanopyHandlerContext): void {
  if (!context.caller.grants.includes(WORKER_GIT_GRANTS.write)) {
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'Effective grants do not authorize the operation.',
      retry: { kind: 'never' },
    });
  }
}

function isChildRepoScope(repoId: string | undefined): repoId is string {
  return repoId !== undefined && repoId !== WORKSPACE_ROOT_REPO_ID;
}

function validateOptionalRepoId(repoId: string | undefined): void {
  if (repoId === undefined || repoId === WORKSPACE_ROOT_REPO_ID) return;
  if (!isValidId(repoId)) {
    throw invalid('Invalid repoId');
  }
}

function selectionCacheKey(
  selections: CoreWorkspaceHomeEnvironmentDiscoverParams['pluginSelections'],
): string {
  return selections ? JSON.stringify(selections) : 'default';
}

function linkAbortSignals(
  parent: AbortSignal,
  subscribe?: (onAbort: () => void) => () => void,
): { readonly controller: AbortController; readonly cleanup: () => void } {
  const controller = new AbortController();
  const abortFromParent = (): void => {
    controller.abort(parent.reason);
  };
  if (parent.aborted) {
    controller.abort(parent.reason);
  } else {
    parent.addEventListener('abort', abortFromParent, { once: true });
  }
  const unsubscribe = subscribe ? subscribe(() => controller.abort()) : null;
  return {
    controller,
    cleanup: (): void => {
      parent.removeEventListener('abort', abortFromParent);
      unsubscribe?.();
    },
  };
}

export interface HomeEnvironmentDiscoveryHandlers {
  readonly discoverHomeEnvironment: (
    params: CoreWorkspaceHomeEnvironmentDiscoverParams,
    context: CanopyHandlerContext,
  ) => Promise<CoreWorkspaceHomeEnvironmentDiscoverResult>;
  readonly discoverWorktreeEnvironment: (
    params: CoreWorkspaceWorktreeEnvironmentDiscoverParams,
    context: CanopyHandlerContext,
  ) => Promise<CoreWorkspaceWorktreeEnvironmentDiscoverResult>;
}

/**
 * Core-daemon handlers for `core.workspace.homeEnvironment.discover` and
 * `core.workspace.worktreeEnvironment.discover` (CAN-9912).
 *
 * Resolves working directories solely from the daemon's own W5 records (or
 * managed Bot/App Advisor homes), owns the 5-minute TTL Home discovery cache,
 * dispatches `worker.git.checkout.repoShadow.ensure` with purpose `discovery`
 * for remote-backed baselines, and runs Claude/Codex/Ollama provider discovery
 * inside the daemon with zero Electron-main process spawning.
 */
export function createHomeEnvironmentDiscoveryHandlers(
  ports: HomeEnvironmentDiscoveryPorts,
): HomeEnvironmentDiscoveryHandlers {
  const now = ports.now ?? Date.now;
  const discoveryCache = new Map<
    string,
    { at: number; discovery: CoreWorkspaceHomeEnvironmentDiscovery }
  >();

  const sweepExpiredCache = (currentMs: number): void => {
    for (const [key, entry] of discoveryCache) {
      if (currentMs - entry.at >= HOME_DISCOVERY_CACHE_TTL_MS) {
        discoveryCache.delete(key);
      }
    }
  };

  const storeCachedDiscovery = (
    cacheKey: string,
    discoveredAtMs: number,
    discovery: CoreWorkspaceHomeEnvironmentDiscovery,
  ): void => {
    sweepExpiredCache(discoveredAtMs);
    discoveryCache.delete(cacheKey);
    while (discoveryCache.size >= HOME_DISCOVERY_CACHE_MAX_ENTRIES) {
      const oldest = discoveryCache.keys().next().value;
      if (oldest === undefined) break;
      discoveryCache.delete(oldest);
    }
    discoveryCache.set(cacheKey, { at: discoveredAtMs, discovery });
  };

  const resolveHomeCwd = async (
    params: CoreWorkspaceHomeEnvironmentDiscoverParams,
    context: CanopyHandlerContext,
  ): Promise<string | null> => {
    await ports.guardBotEntry(params.workspaceId);
    const { target } = params;
    if (target.kind === 'worktree') {
      return ports.resolveWorktreeCwd(
        params.workspaceId,
        target.worktreeId,
        target.repoId,
      );
    }
    if (target.kind === 'cowork') {
      return ports.resolveCoworkRoot(params.workspaceId);
    }
    if (MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(params.workspaceId)) {
      throw invalid(`Project ${params.workspaceId} has no baseline.`);
    }
    const config = await ports.resolveBaselineConfig(params.workspaceId);
    if (!config) return null;
    let repoPath: string | null = null;
    if (isChildRepoScope(target.repoId)) {
      if (config.type === 'multi-repo') {
        const repo = config.repos.find(
          (candidate) => candidate.id === target.repoId,
        );
        repoPath = repo ? repo.repoPath : null;
      }
    } else if (config.type === 'single-repo') {
      repoPath = config.repoPath ?? null;
    } else if (config.type === 'multi-repo') {
      repoPath = config.sourceRepoPath ?? null;
    }
    if (!repoPath) return null;

    const scope = isChildRepoScope(target.repoId)
      ? { workspaceId: params.workspaceId, repoId: target.repoId }
      : { workspaceId: params.workspaceId };
    const origin = await ports.probeOrigin(scope, context);
    if (origin === 'notRepository') return null;
    if (origin === 'absent') {
      return ports.referenceRoot(repoPath);
    }
    assertGitWriter(context);
    const shadow = await ports.ensureShadow(scope, context);
    return shadow.outcome === 'ready' ? shadow.checkoutPath : null;
  };

  return {
    discoverHomeEnvironment: async (params, context) => {
      requireDesktopPeer(context);
      if (!isValidId(params.workspaceId)) {
        throw invalid('Invalid workspaceId');
      }
      if (params.target.kind === 'worktree') {
        if (!isValidId(params.target.worktreeId)) {
          throw invalid('Invalid worktreeId');
        }
        validateOptionalRepoId(params.target.repoId);
      } else if (params.target.kind === 'baseline') {
        validateOptionalRepoId(params.target.repoId);
      }

      const cwd = await resolveHomeCwd(params, context);
      if (!cwd) return { discovery: null };

      const target = params.target;
      const canDiscover = async (): Promise<boolean> => {
        if (target.kind === 'worktree') {
          return ports.isWorktreeAvailable(
            params.workspaceId,
            target.worktreeId,
            cwd,
          );
        }
        return ports.checkWorkingDirectory(cwd);
      };

      // Refusals must neither read nor populate the discovery cache.
      if (!(await canDiscover())) return { discovery: null };

      const providerType = params.providerType ?? 'claude';
      const defaultsRevision = await ports.computeDefaultsRevision(
        params.workspaceId,
        context.signal,
      );
      // Scoped to the workspace and target too: two targets resolving to one
      // folder still read different layers and admissions.
      const cacheKey = JSON.stringify([
        params.workspaceId,
        target,
        cwd,
        providerType,
        selectionCacheKey(params.pluginSelections),
        defaultsRevision,
      ]);

      if (!params.force) {
        const cached = discoveryCache.get(cacheKey);
        if (cached && now() - cached.at < HOME_DISCOVERY_CACHE_TTL_MS) {
          return { discovery: cached.discovery };
        }
      }

      const subscribeRemoval = ports.subscribeWorktreeRemoval;
      const { controller, cleanup } = linkAbortSignals(
        context.signal,
        target.kind === 'worktree' && subscribeRemoval
          ? (onAbort): (() => void) =>
              subscribeRemoval(params.workspaceId, target.worktreeId, onAbort)
          : undefined,
      );

      let discovery: CoreWorkspaceHomeEnvironmentDiscovery | null;
      try {
        discovery = await ports.discoverProvider({
          cwd,
          providerType,
          workspaceId: params.workspaceId,
          worktreeId: HOME_DISCOVERY_WORKTREE_ID,
          chatId: HOME_DISCOVERY_CHAT_ID,
          pluginSelections: params.pluginSelections,
          selectionMode: 'draft',
          strictEmptyMcpConfig: target.kind === 'baseline',
          safeProjectDiscovery: target.kind === 'baseline',
          signal: controller.signal,
          context,
          canDiscover,
        });
      } finally {
        cleanup();
      }

      if (!discovery || controller.signal.aborted || !(await canDiscover())) {
        return { discovery: null };
      }

      storeCachedDiscovery(cacheKey, now(), discovery);
      return { discovery };
    },

    discoverWorktreeEnvironment: async (params, context) => {
      requireDesktopPeer(context);
      if (!isValidId(params.workspaceId)) {
        throw invalid('Invalid workspaceId');
      }
      if (!isValidId(params.worktreeId)) {
        throw invalid('Invalid worktreeId');
      }
      if (params.chatId !== undefined && !isValidId(params.chatId)) {
        throw invalid('Invalid chatId');
      }
      validateOptionalRepoId(params.selectedRepoId);

      const botScope = isBotProjectId(params.workspaceId);
      let cwd: string | null;
      if (botScope) {
        if (params.workspaceId === APP_ADVISOR_PROJECT_ID) {
          await ports.ensureAppAdvisorHomeScaffold(context);
        } else {
          await ports.guardBotEntry(params.workspaceId);
        }
        cwd = await ports.resolveBotWorktreeCwd(
          params.workspaceId,
          params.worktreeId,
        );
      } else {
        cwd = await ports.resolveWorktreeCwd(
          params.workspaceId,
          params.worktreeId,
          params.selectedRepoId,
        );
      }
      if (!cwd) return { discovery: null };

      const canDiscover = async (): Promise<boolean> => {
        if (botScope) return ports.checkWorkingDirectory(cwd);
        return ports.isWorktreeAvailable(
          params.workspaceId,
          params.worktreeId,
          cwd,
        );
      };
      if (!(await canDiscover())) return { discovery: null };

      const subscribeRemoval = ports.subscribeWorktreeRemoval;
      const { controller, cleanup } = linkAbortSignals(
        context.signal,
        !botScope && subscribeRemoval
          ? (onAbort): (() => void) =>
              subscribeRemoval(params.workspaceId, params.worktreeId, onAbort)
          : undefined,
      );

      const providerType = params.providerType ?? 'claude';
      let discovery: CoreWorkspaceHomeEnvironmentDiscovery | null;
      try {
        discovery = await ports.discoverProvider({
          cwd,
          providerType,
          workspaceId: params.workspaceId,
          worktreeId: params.worktreeId,
          chatId: params.chatId ?? WORKTREE_DISCOVERY_DEFAULT_CHAT_ID,
          pluginSelections: params.pluginSelections,
          selectionMode: params.chatId === undefined ? 'scope' : 'chat',
          strictEmptyMcpConfig: false,
          safeProjectDiscovery: false,
          signal: controller.signal,
          context,
          canDiscover,
        });
      } finally {
        cleanup();
      }

      if (!discovery || controller.signal.aborted || !(await canDiscover())) {
        return { discovery: null };
      }
      // The worktree's saved discovery stays with its list writer, which
      // keeps it in the worktree's sidecar file: the caller records the
      // result there, so nothing here writes `worktrees.json`.
      return { discovery };
    },
  };
}

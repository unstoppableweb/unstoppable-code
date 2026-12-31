import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CoreWorktreeRepoAddParamsSchema,
  CoreWorktreeRepoAddResultSchema,
  CoreWorktreeRepoRemoveParamsSchema,
  CoreWorktreeRepoRemoveResultSchema,
  MUTATION_FENCE_RESERVED_WORKSPACE_IDS,
  type CanopyCallerDescriptor,
  type CoreWorktreeRepoAddParams,
  type CoreWorktreeRepoAddResult,
  type CoreWorktreeRepoRemoveParams,
  type CoreWorktreeRepoRemoveResult,
} from '@canopy/protocol/canopy-core';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import { daemonGitRequestExecution } from '../canopy-runtime/daemon-git-environment';
import { isDaemonRoutableWindowCaller } from '../canopy-runtime/daemon-routable-caller';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import {
  acquireDaemonSession,
  hostPlatform,
} from './daemon-workspace-metadata-route';
import { isWritableScope } from './read-only-scope';

/**
 * Multi-repo worktree repo membership mutations (`core.worktree.repo.add` and
 * `core.worktree.repo.remove`) routed to `core-daemon` on macOS, Linux, and
 * Windows (CAN-9912).
 */
export const DAEMON_WORKTREE_REPO_MEMBERSHIP_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const ADD_OP = 'core.worktree.repo.add';
const REMOVE_OP = 'core.worktree.repo.remove';

export interface DaemonWorktreeRepoMembershipClient {
  readonly instruction: ElectronDaemonClient['instruction'];
  readonly signal: AbortSignal;
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

export interface DaemonWorktreeRepoMembershipRouteOptions {
  /** Test-only; production reads the host's platform. */
  readonly platform?: PlatformOperatingSystem | null;
  /** False while the daemon is latched unreachable: no attach is tried. */
  readonly reachable?: () => boolean;
  /** Main's own proven-peer session; throws an unreachable daemon as such. */
  readonly session: () => Promise<DaemonWorktreeRepoMembershipClient>;
  /** Why an error means no daemon was reached, or null. */
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback?: (reason: BackgroundServiceUnreachableReason) => void;
  /** Called with each routed mutation's settlement, so shutdown can wait. */
  readonly track?: (pending: Promise<unknown>) => void;
}

export interface DaemonWorktreeRepoMembershipRoute {
  /**
   * Returns the daemon result when the daemon handled the add, or `null` when
   * this host/session does not advertise the operation. Pre-send daemon
   * outages fail closed with `CanopyOperationError(unavailable)`.
   */
  addRepo(
    params: CoreWorktreeRepoAddParams,
  ): Promise<CoreWorktreeRepoAddResult | null>;
  /**
   * Returns the daemon result when the daemon handled the remove, or `null`
   * when this host/session does not advertise the operation. Pre-send daemon
   * outages fail closed with `CanopyOperationError(unavailable)`.
   */
  removeRepo(
    params: CoreWorktreeRepoRemoveParams,
  ): Promise<CoreWorktreeRepoRemoveResult | null>;
}

export function createDaemonWorktreeRepoMembershipRoute(
  options: DaemonWorktreeRepoMembershipRouteOptions,
): DaemonWorktreeRepoMembershipRoute {
  const platform =
    options.platform === undefined ? hostPlatform() : options.platform;
  const selected =
    platform !== null &&
    DAEMON_WORKTREE_REPO_MEMBERSHIP_PLATFORMS[platform] === true;

  return {
    addRepo(params) {
      if (!selected) return Promise.resolve(null);
      const parsed = CoreWorktreeRepoAddParamsSchema.safeParse(params);
      if (!parsed.success) return Promise.resolve(null);
      const pending = (async (): Promise<CoreWorktreeRepoAddResult | null> => {
        const client = await acquireDaemonSession(options, true);
        if (!client?.manifest.has('operations', ADD_OP)) return null;
        const raw = await client.instruction(ADD_OP, parsed.data, {
          signal: client.signal,
          execution: daemonGitRequestExecution(
            'repository-write',
            platform ?? undefined,
          ),
        });
        return CoreWorktreeRepoAddResultSchema.parse(raw);
      })();
      options.track?.(pending);
      return pending;
    },
    removeRepo(params) {
      if (!selected) return Promise.resolve(null);
      const parsed = CoreWorktreeRepoRemoveParamsSchema.safeParse(params);
      if (!parsed.success) return Promise.resolve(null);
      const pending =
        (async (): Promise<CoreWorktreeRepoRemoveResult | null> => {
          const client = await acquireDaemonSession(options, true);
          if (!client?.manifest.has('operations', REMOVE_OP)) return null;
          const raw = await client.instruction(REMOVE_OP, parsed.data, {
            signal: client.signal,
          });
          return CoreWorktreeRepoRemoveResultSchema.parse(raw);
        })();
      options.track?.(pending);
      return pending;
    },
  };
}

let activeRoute: DaemonWorktreeRepoMembershipRoute | null = null;

export function registerDaemonWorktreeRepoMembershipRoute(
  route: DaemonWorktreeRepoMembershipRoute,
): () => void {
  activeRoute = route;
  return () => {
    if (activeRoute === route) activeRoute = null;
  };
}

function canRoute(
  workspaceId: string,
  caller: CanopyCallerDescriptor | undefined,
): boolean {
  if (!activeRoute) return false;
  if (!caller || !isDaemonRoutableWindowCaller(caller)) return false;
  if (MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(workspaceId)) return false;
  if (!isWritableScope(workspaceId)) return false;
  return true;
}

export function routeWorktreeRepoAdd(
  params: CoreWorktreeRepoAddParams,
  caller: CanopyCallerDescriptor | undefined,
): Promise<CoreWorktreeRepoAddResult | null> {
  if (!canRoute(params.workspaceId, caller) || !activeRoute)
    return Promise.resolve(null);
  return activeRoute.addRepo(params);
}

export function routeWorktreeRepoRemove(
  params: CoreWorktreeRepoRemoveParams,
  caller: CanopyCallerDescriptor | undefined,
): Promise<CoreWorktreeRepoRemoveResult | null> {
  if (!canRoute(params.workspaceId, caller) || !activeRoute)
    return Promise.resolve(null);
  return activeRoute.removeRepo(params);
}

export function isWorktreeRepoMembershipUnavailable(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.kind === 'unavailable'
  );
}

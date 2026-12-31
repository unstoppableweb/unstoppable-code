import { isCanopyAnswer } from '@canopy/core-client/outcome';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  isCoreWorkspaceLifecycleCaller,
  isLocalDesktopAgentActionCaller,
  type CoreWorkspaceImportRefusalHandlers,
} from '@canopy/core-runtime/node/workspace/lifecycle-commands';
import type { CoreWorkspaceImportParams } from '@canopy/protocol/canopy-core';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import {
  answerWorkspaceLifecycleProjection,
  takeWorkspaceLifecycleProjection,
} from '../canopy-runtime/workspace-lifecycle-dispatch';
import { hostPlatform, payloadOf } from './daemon-workspace-metadata-route';

/**
 * `core.workspace.import` on core-daemon (CAN-9912). No desktop host serves
 * wire imports yet, so every non-projected call answers with the typed refusal
 * its page documents (CAN-5551). Main checks authority and caller admission
 * first (because the daemon sees only main's own session), preserves in-process
 * IPC projections (`workspace:add-from-folder`, `workspace:import-from-repo`,
 * `workspace:add-from-remote`) untouched, and forwards admitted wire calls to
 * the daemon on main's own session.
 *
 * The wire operation reads and writes nothing on either side. An unselected
 * host, a latched or unreachable daemon, one that doesn't offer the operation,
 * or a call whose answer was lost is refused in process with the same handler,
 * so the answer never depends on where it was decided.
 */

export const DAEMON_WORKSPACE_IMPORT_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const IMPORT = 'core.workspace.import';
/** Offered only to the launching desktop's proven peer (core.worktree.write). */
const PEER_ONLY_OPERATION = 'core.worktree.hooks.setPaused';

export interface DaemonWorkspaceImportClient {
  readonly instruction: ElectronDaemonClient['instruction'];
  readonly signal: AbortSignal;
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

export interface DaemonWorkspaceImportRouteOptions {
  /** Test-only; production reads the host's platform. */
  readonly platform?: PlatformOperatingSystem | null;
  /** False while the daemon is latched unreachable: no attach is tried. */
  readonly reachable?: () => boolean;
  /** Main's own session; throws an unreachable daemon as such. */
  readonly session: () => Promise<DaemonWorkspaceImportClient>;
  /** Why an error means no daemon was reached, or null. */
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback?: (reason: BackgroundServiceUnreachableReason) => void;
}

export interface DaemonWorkspaceImportRoute {
  /**
   * Throws the daemon's typed refusal. Resolves only when no daemon answered,
   * so the caller refuses in process.
   */
  refuse(
    params: CoreWorkspaceImportParams,
    idempotencyKey: string,
  ): Promise<void>;
}

/** The daemon accepted an operation no desktop host can run on the wire. */
function unexpectedResult(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'internal',
    message: `${IMPORT} answered without refusing on this host.`,
    retry: { kind: 'never' },
  });
}

/** Constructing the route makes no daemon contact. */
export function createDaemonWorkspaceImportRoute(
  options: DaemonWorkspaceImportRouteOptions,
): DaemonWorkspaceImportRoute {
  const platform =
    options.platform === undefined ? hostPlatform() : options.platform;
  const selected =
    platform !== null && DAEMON_WORKSPACE_IMPORT_PLATFORMS[platform] === true;

  async function connect(): Promise<DaemonWorkspaceImportClient | null> {
    if (!selected || options.reachable?.() === false) return null;
    let client: DaemonWorkspaceImportClient;
    try {
      client = await options.session();
    } catch (error) {
      const reason = options.unreachableReason(error);
      if (reason !== null) options.onFallback?.(reason);
      return null;
    }
    // The daemon lists core.workspace.import for any core.workspace.write
    // holder, but admits only the launching desktop's proven leased peer.
    // Check a peer-only operation from the same W5 host so an attached
    // non-peer desktop refuses locally instead of hitting permission_denied.
    return client.manifest.has('operations', IMPORT) &&
      client.manifest.has('operations', PEER_ONLY_OPERATION)
      ? client
      : null;
  }

  return {
    async refuse(params, idempotencyKey) {
      const client = await connect();
      if (client === null) return;
      try {
        await client.instruction(IMPORT, params, {
          signal: client.signal,
          metadata: { idempotencyKey },
        });
      } catch (error) {
        // Only an actual daemon wire answer stands. Locally generated client
        // errors (disconnects, transport cancellation, unknown outcomes)
        // decided nothing since no wire import has an effect: refuse locally.
        if (isCanopyAnswer(error)) {
          const payload = payloadOf(error);
          if (payload !== null) throw new CanopyOperationError(payload);
        }
        return;
      }
      throw unexpectedResult();
    },
  };
}

let active: DaemonWorkspaceImportRoute | null = null;

/** Composition owns the route; an older registration cannot clear a newer one. */
export function registerDaemonWorkspaceImportRoute(
  route: DaemonWorkspaceImportRoute,
): () => void {
  active = route;
  return (): void => {
    if (active === route) active = null;
  };
}

/**
 * The dispatcher's `core.workspace.import`: an admitted caller's non-projected
 * wire call goes to the daemon where a route is registered; foreign-authority
 * and refused callers are refused in process before any daemon contact; active
 * IPC projections run their host request unchanged; and any call no daemon
 * answered is refused by `inProcess`.
 */
export function daemonWorkspaceImportHandler(
  inProcess: CoreWorkspaceImportRefusalHandlers['core.workspace.import'],
  authorityId: string,
): CoreWorkspaceImportRefusalHandlers['core.workspace.import'] {
  return async (params, context) => {
    const key = context.metadata.idempotencyKey;
    if (
      active === null ||
      !key ||
      context.caller.authorityId !== authorityId ||
      (!isCoreWorkspaceLifecycleCaller(context.caller) &&
        !isLocalDesktopAgentActionCaller(context.caller))
    )
      return inProcess(params, context);
    const projection = takeWorkspaceLifecycleProjection(IMPORT);
    if (projection) return answerWorkspaceLifecycleProjection(projection);
    await active.refuse(params, key);
    return inProcess(params, context);
  };
}

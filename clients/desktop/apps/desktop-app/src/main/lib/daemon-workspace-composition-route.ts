import {
  CanopyOperationError,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { isCoreWorkspaceLifecycleCaller } from '@canopy/core-runtime/node/workspace/lifecycle-commands';
import type { CoreCompositionRefusalHandlers } from '@canopy/core-runtime/node/workspace/source-composition-commands';
import type {
  CoreWorkspaceCompositionCombineParams,
  CoreWorkspaceCompositionRetryParams,
  CoreWorkspaceCompositionSplitParams,
} from '@canopy/protocol/canopy-core';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { hostPlatform, payloadOf } from './daemon-workspace-metadata-route';

/**
 * `core.workspace.composition.{combine,retry,split}` on the daemon
 * (CAN-9912). No desktop host runs them, so each answers with the typed
 * refusal its page documents (CAN-5710, CAN-3823). The dispatcher checks the
 * original caller's lifecycle rule here first, because the daemon sees only
 * main's own session; an admitted call is then sent on that session, and
 * the daemon's refusal is the answer.
 *
 * The operations read and write nothing on either side. A host that isn't
 * selected, a latched or unreachable daemon, one that doesn't offer the
 * operation, or a call that never got an answer is refused in process with
 * the same handler, so the answer never depends on where it was decided.
 */

/**
 * Which hosts send them to the daemon: every one. The daemon's module needs
 * no peer proof, filesystem or Git, so nothing about it is POSIX-only.
 */
export const DAEMON_WORKSPACE_COMPOSITION_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const COMBINE = 'core.workspace.composition.combine';
const RETRY = 'core.workspace.composition.retry';
const SPLIT = 'core.workspace.composition.split';

/** One of the three, with the params the dispatcher already validated. */
export type DaemonCompositionRequest =
  | { operation: typeof COMBINE; params: CoreWorkspaceCompositionCombineParams }
  | { operation: typeof RETRY; params: CoreWorkspaceCompositionRetryParams }
  | { operation: typeof SPLIT; params: CoreWorkspaceCompositionSplitParams };

export interface DaemonWorkspaceCompositionClient {
  readonly instruction: ElectronDaemonClient['instruction'];
  readonly signal: AbortSignal;
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

export interface DaemonWorkspaceCompositionRouteOptions {
  /** Test-only; production reads the host's platform. */
  readonly platform?: PlatformOperatingSystem | null;
  /** False while the daemon is latched unreachable: no attach is tried. */
  readonly reachable?: () => boolean;
  /** Main's own session; throws an unreachable daemon as such. */
  readonly session: () => Promise<DaemonWorkspaceCompositionClient>;
  /** Why an error means no daemon was reached, or null. */
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback?: (reason: BackgroundServiceUnreachableReason) => void;
}

export interface DaemonWorkspaceCompositionRoute {
  /**
   * Throws the daemon's typed refusal. Resolves only when no daemon answered,
   * so the caller refuses in process.
   */
  refuse(
    request: DaemonCompositionRequest,
    idempotencyKey: string,
  ): Promise<void>;
}

/** The daemon accepted an operation no host can run. */
function unexpectedResult(operation: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'internal',
    message: `${operation} answered without refusing on this host.`,
    retry: { kind: 'never' },
  });
}

/** Constructing the route makes no daemon contact. */
export function createDaemonWorkspaceCompositionRoute(
  options: DaemonWorkspaceCompositionRouteOptions,
): DaemonWorkspaceCompositionRoute {
  const platform =
    options.platform === undefined ? hostPlatform() : options.platform;
  const selected =
    platform !== null &&
    DAEMON_WORKSPACE_COMPOSITION_PLATFORMS[platform] === true;

  async function connect(
    operation: DaemonCompositionRequest['operation'],
  ): Promise<DaemonWorkspaceCompositionClient | null> {
    if (!selected || options.reachable?.() === false) return null;
    let client: DaemonWorkspaceCompositionClient;
    try {
      client = await options.session();
    } catch (error) {
      const reason = options.unreachableReason(error);
      if (reason === null) throw error;
      options.onFallback?.(reason);
      return null;
    }
    return client.manifest.has('operations', operation) ? client : null;
  }

  function send(
    client: DaemonWorkspaceCompositionClient,
    request: DaemonCompositionRequest,
    idempotencyKey: string,
  ): Promise<unknown> {
    const call = { signal: client.signal, metadata: { idempotencyKey } };
    switch (request.operation) {
      case COMBINE:
        return client.instruction(COMBINE, request.params, call);
      case RETRY:
        return client.instruction(RETRY, request.params, call);
      case SPLIT:
        return client.instruction(SPLIT, request.params, call);
    }
  }

  return {
    async refuse(request, idempotencyKey) {
      const client = await connect(request.operation);
      if (client === null) return;
      try {
        await send(client, request, idempotencyKey);
      } catch (error) {
        const payload = payloadOf(error);
        // The daemon's typed answer stands. A lost one decided nothing,
        // since none of the three has an effect: refuse in process.
        if (payload !== null) throw new CanopyOperationError(payload);
        return;
      }
      throw unexpectedResult(request.operation);
    },
  };
}

let active: DaemonWorkspaceCompositionRoute | null = null;

/** Composition owns the route; an older registration cannot clear a newer one. */
export function registerDaemonWorkspaceCompositionRoute(
  route: DaemonWorkspaceCompositionRoute,
): () => void {
  active = route;
  return (): void => {
    if (active === route) active = null;
  };
}

/**
 * The dispatcher's combine, retry and split: an admitted lifecycle caller's
 * call goes to the daemon where a route is registered; everything else, and
 * any call no daemon answered, is refused by `inProcess`.
 */
export function daemonCompositionRefusalHandlers(
  inProcess: CoreCompositionRefusalHandlers,
): CoreCompositionRefusalHandlers {
  const routed = async (
    context: CanopyHandlerContext,
    request: DaemonCompositionRequest,
  ): Promise<void> => {
    const key = context.metadata.idempotencyKey;
    if (
      active === null ||
      !key ||
      !isCoreWorkspaceLifecycleCaller(context.caller)
    )
      return;
    await active.refuse(request, key);
  };
  return {
    [COMBINE]: async (params, context) => {
      await routed(context, { operation: COMBINE, params });
      return inProcess[COMBINE](params, context);
    },
    [RETRY]: async (params, context) => {
      await routed(context, { operation: RETRY, params });
      return inProcess[RETRY](params, context);
    },
    [SPLIT]: async (params, context) => {
      await routed(context, { operation: SPLIT, params });
      return inProcess[SPLIT](params, context);
    },
  };
}

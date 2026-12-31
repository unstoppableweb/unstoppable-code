import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  canopyUnavailableError,
  type CanopyHandlerContext,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CONFIG_GRANTS,
  isConfigDocumentWritesHeld,
  type CanopyCallerDescriptor,
  type ConfigGetResult,
  type ConfigUpdateParams,
} from '@canopy/protocol/canopy-core';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from './electron-daemon-connection';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { ElectronDaemonClient } from './electron-daemon-host';

/**
 * Electron main's `core.config.update` on the daemon (CAN-9905). Where the
 * daemon owns preferences, Electron main's desktop
 * dispatcher sends eligible preference-namespace updates on main's own proven
 * peer session. An unselected host or an attached desktop without the
 * operation stays in process. An outage or a write latch refusal is a keyed
 * refusal for every caller, with no in-process write (CAN-9913 L7 S5). Never
 * replay a possibly sent write.
 */

/** Which hosts send `core.config.update` to the daemon. */
export const DAEMON_CONFIG_UPDATE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  // Windows main is the proven peer of the daemon it spawned (CAN-5771 D19,
  // #13001); an attached desktop is offered no `core.config.write`, so the
  // manifest check keeps its update in process before the send.
  win32: true,
};

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

function toOperationError(error: unknown): unknown {
  return error instanceof CanopyClientError
    ? new CanopyOperationError(error.payload, error)
    : error;
}

export interface DaemonConfigUpdateClient {
  readonly instruction: ElectronDaemonClient['instruction'];
  /** The provider carry-over summary's read (CAN-9909). */
  readonly query: ElectronDaemonClient['query'];
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
  readonly signal: AbortSignal;
}

export interface DaemonConfigUpdateRouteOptions {
  readonly platform?: PlatformOperatingSystem | null;
  readonly reachable?: () => boolean;
  readonly session: () => Promise<DaemonConfigUpdateClient>;
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback?: (reason: BackgroundServiceUnreachableReason) => void;
}

export interface DaemonConfigUpdateRoute {
  update(
    this: void,
    params: ConfigUpdateParams,
    context: CanopyHandlerContext,
    inProcess: () => Promise<ConfigGetResult>,
  ): Promise<ConfigGetResult>;
}

/** Constructing the route makes no daemon contact. */
export function createDaemonConfigUpdateRoute(
  options: DaemonConfigUpdateRouteOptions,
): DaemonConfigUpdateRoute {
  const platform =
    options.platform === undefined ? hostPlatform() : options.platform;
  const selected =
    platform !== null && DAEMON_CONFIG_UPDATE_PLATFORMS[platform] === true;

  return {
    async update(params, context, inProcess) {
      if (!selected) return inProcess();
      let client: DaemonConfigUpdateClient | undefined;
      if (options.reachable?.() !== false) {
        try {
          client = await options.session();
        } catch (error) {
          const reason = options.unreachableReason(error);
          if (reason === null) throw toOperationError(error);
          options.onFallback?.(reason);
        }
      }
      if (!client)
        throw canopyUnavailableError(undefined, {
          kind: 'same_idempotency_key',
        });
      if (!client.manifest.has('operations', 'core.config.update'))
        return inProcess();
      try {
        return await client.instruction('core.config.update', params, {
          signal: context.signal,
          metadata: { idempotencyKey: params._meta.idempotencyKey },
        });
      } catch (error) {
        // A write latch refusal (the handler never ran) keeps its typed
        // reason and retry directive for the caller.
        if (
          !(
            error instanceof CanopyClientError &&
            isConfigDocumentWritesHeld(error.payload)
          ) &&
          client.signal.aborted
        )
          options.onFallback?.('connection_lost');
        throw toOperationError(error);
      }
    },
  };
}

const owner = new AbortController();

/**
 * Main's one `core.config.write` session; Browse for Git (CAN-9912) and the
 * provider carry-over summary (CAN-9909) share it, so no other caller or
 * connection.
 */
export async function daemonConfigUpdateSession(): Promise<DaemonConfigUpdateClient> {
  getElectronDaemonHealth().setConsumerEnabled('config_updates', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  // Every routed update commits as this client, never as the window or
  // agent action that asked: main's preferences client must read the commit
  // as foreign, re-read and apply it, which the adapter's catch-up waits for.
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:config-updates',
    authorityId,
    interfaceKind: 'desktop',
    grants: [CONFIG_GRANTS.read, CONFIG_GRANTS.write],
  };
  return (await getElectronDaemonConnections().get(caller, owner.signal))
    .client;
}

/** The adapter loads this module lazily on the first eligible update. */
export const updateConfigNamespaceInDaemon = createDaemonConfigUpdateRoute({
  reachable: () => !getElectronDaemonHealth().isLatched(),
  session: daemonConfigUpdateSession,
  unreachableReason: daemonUnreachableReason,
  onFallback: (reason) =>
    getElectronDaemonHealth().noteFallback('config_updates', reason),
}).update;

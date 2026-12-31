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

export const DAEMON_CONFIG_UPDATE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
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
  readonly query: ElectronDaemonClient['query'];
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
  readonly signal: AbortSignal;
}

export interface DaemonConfigUpdateRouteOptions {
  readonly reachable: () => boolean;
  readonly session: () => Promise<DaemonConfigUpdateClient>;
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback: (reason: BackgroundServiceUnreachableReason) => void;
}

export interface DaemonConfigUpdateRoute {
  update(
    this: void,
    params: ConfigUpdateParams,
    context: CanopyHandlerContext,
    inProcess: () => Promise<ConfigGetResult>,
  ): Promise<ConfigGetResult>;
}

export function createDaemonConfigUpdateRoute(
  options: DaemonConfigUpdateRouteOptions,
): DaemonConfigUpdateRoute {
  const platform = hostPlatform();
  const selected =
    platform !== null && DAEMON_CONFIG_UPDATE_PLATFORMS[platform] === true;

  return {
    async update(params, context, inProcess) {
      if (!selected) return inProcess();
      let client: DaemonConfigUpdateClient | undefined;
      if (options.reachable()) {
        try {
          client = await options.session();
        } catch (error) {
          const reason = options.unreachableReason(error);
          if (reason === null) throw toOperationError(error);
          options.onFallback(reason);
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
        if (
          !(
            error instanceof CanopyClientError &&
            isConfigDocumentWritesHeld(error.payload)
          ) &&
          client.signal.aborted
        )
          options.onFallback('connection_lost');
        throw toOperationError(error);
      }
    },
  };
}

const owner = new AbortController();

export async function daemonConfigUpdateSession(): Promise<DaemonConfigUpdateClient> {
  getElectronDaemonHealth().setConsumerEnabled('config_updates', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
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

export const updateConfigNamespaceInDaemon = createDaemonConfigUpdateRoute({
  reachable: () => !getElectronDaemonHealth().isLatched(),
  session: daemonConfigUpdateSession,
  unreachableReason: daemonUnreachableReason,
  onFallback: (reason) =>
    getElectronDaemonHealth().noteFallback('config_updates', reason),
}).update;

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

export const DAEMON_WORKSPACE_IMPORT_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const IMPORT = 'core.workspace.import';
const PEER_ONLY_OPERATION = 'core.worktree.hooks.setPaused';

export interface DaemonWorkspaceImportClient {
  readonly instruction: ElectronDaemonClient['instruction'];
  readonly signal: AbortSignal;
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

export interface DaemonWorkspaceImportRouteOptions {
  readonly reachable?: () => boolean;
  readonly session: () => Promise<DaemonWorkspaceImportClient>;
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback?: (reason: BackgroundServiceUnreachableReason) => void;
}

export interface DaemonWorkspaceImportRoute {
  refuse(
    params: CoreWorkspaceImportParams,
    idempotencyKey: string,
  ): Promise<void>;
}

function unexpectedResult(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'internal',
    message: `${IMPORT} answered without refusing on this host.`,
    retry: { kind: 'never' },
  });
}

export function createDaemonWorkspaceImportRoute(
  options: DaemonWorkspaceImportRouteOptions,
): DaemonWorkspaceImportRoute {
  const platform = hostPlatform();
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

export function registerDaemonWorkspaceImportRoute(
  route: DaemonWorkspaceImportRoute,
): () => void {
  active = route;
  return (): void => {
    if (active === route) active = null;
  };
}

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

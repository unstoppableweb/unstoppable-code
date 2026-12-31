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
  readonly reachable?: () => boolean;
  readonly session: () => Promise<DaemonWorkspaceCompositionClient>;
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback?: (reason: BackgroundServiceUnreachableReason) => void;
}

export interface DaemonWorkspaceCompositionRoute {
  refuse(
    request: DaemonCompositionRequest,
    idempotencyKey: string,
  ): Promise<void>;
}

function unexpectedResult(operation: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'internal',
    message: `${operation} answered without refusing on this host.`,
    retry: { kind: 'never' },
  });
}

export function createDaemonWorkspaceCompositionRoute(
  options: DaemonWorkspaceCompositionRouteOptions,
): DaemonWorkspaceCompositionRoute {
  const platform = hostPlatform();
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
        if (payload !== null) throw new CanopyOperationError(payload);
        return;
      }
      throw unexpectedResult(request.operation);
    },
  };
}

let active: DaemonWorkspaceCompositionRoute | null = null;

export function registerDaemonWorkspaceCompositionRoute(
  route: DaemonWorkspaceCompositionRoute,
): () => void {
  active = route;
  return (): void => {
    if (active === route) active = null;
  };
}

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

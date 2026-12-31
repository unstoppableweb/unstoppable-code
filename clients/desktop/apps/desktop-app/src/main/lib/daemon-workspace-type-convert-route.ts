import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CoreWorkspaceTypeConvertParamsSchema,
  CoreWorkspaceTypeConvertResultSchema,
  MUTATION_FENCE_RESERVED_WORKSPACE_IDS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import { isDaemonRoutableWindowCaller } from '../canopy-runtime/daemon-routable-caller';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import {
  acquireDaemonSession,
  hostPlatform,
  isDefiniteRefusal,
  payloadOf,
} from './daemon-workspace-metadata-route';
import { isWritableScope } from './read-only-scope';

export const DAEMON_WORKSPACE_TYPE_CONVERT_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const TYPE_CONVERT = 'core.workspace.type.convert';
const PEER_ONLY_OPERATION = 'core.worktree.hooks.setPaused';

export interface DaemonWorkspaceTypeConvertClient {
  readonly instruction: ElectronDaemonClient['instruction'];
  readonly signal: AbortSignal;
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

export interface DaemonWorkspaceTypeConvertRouteOptions {
  readonly platform?: PlatformOperatingSystem | null;
  readonly reachable?: () => boolean;
  readonly session: () => Promise<DaemonWorkspaceTypeConvertClient>;
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback?: (reason: BackgroundServiceUnreachableReason) => void;
  readonly track?: (pending: Promise<unknown>) => void;
}

export interface DaemonWorkspaceTypeConvertRoute {
  convertToSingleRepo(workspaceId: string): Promise<boolean>;
}

const maybeConverted = new WeakSet<object>();

export function mayHaveBeenConverted(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && maybeConverted.has(error)
  );
}

function mayHaveCompleted(idempotencyKey: string): CanopyOperationError {
  const error = new CanopyOperationError({
    kind: 'unavailable',
    message:
      'This project may have been converted. Check the project before trying again.',
    details: { idempotencyKey },
    retry: { kind: 'after_refresh', resource: 'workspaces' },
  });
  maybeConverted.add(error);
  return error;
}

export function createDaemonWorkspaceTypeConvertRoute(
  options: DaemonWorkspaceTypeConvertRouteOptions,
): DaemonWorkspaceTypeConvertRoute {
  const platform =
    options.platform === undefined ? hostPlatform() : options.platform;
  const selected =
    platform !== null &&
    DAEMON_WORKSPACE_TYPE_CONVERT_PLATFORMS[platform] === true;
  return {
    convertToSingleRepo(workspaceId) {
      if (!selected) return Promise.resolve(false);
      const key = randomUUID();
      const params = CoreWorkspaceTypeConvertParamsSchema.safeParse({
        workspaceId,
        targetKind: 'single_repo',
        _meta: { idempotencyKey: key },
      });
      if (!params.success) return Promise.resolve(false);
      const pending = (async (): Promise<boolean> => {
        const client = (await acquireDaemonSession(
          options,
          true,
        )) as DaemonWorkspaceTypeConvertClient;
        if (
          !client.manifest.has('operations', TYPE_CONVERT) ||
          !client.manifest.has('operations', PEER_ONLY_OPERATION)
        )
          return false;
        try {
          CoreWorkspaceTypeConvertResultSchema.parse(
            await client.instruction(TYPE_CONVERT, params.data, {
              signal: client.signal,
              metadata: { idempotencyKey: key },
            }),
          );
          return true;
        } catch (error) {
          const payload = payloadOf(error);
          if (payload !== null && isDefiniteRefusal(payload))
            throw new CanopyOperationError(payload);
          throw mayHaveCompleted(key);
        }
      })();
      options.track?.(pending);
      return pending;
    },
  };
}

let active: DaemonWorkspaceTypeConvertRoute | null = null;

export function registerDaemonWorkspaceTypeConvertRoute(
  route: DaemonWorkspaceTypeConvertRoute,
): () => void {
  active = route;
  return (): void => {
    if (active === route) active = null;
  };
}

export function routeWorkspaceSingleRepoConversion(
  workspaceId: string,
  caller: CanopyCallerDescriptor | undefined,
): Promise<boolean> {
  if (
    active === null ||
    !isDaemonRoutableWindowCaller(caller) ||
    !isWritableScope(workspaceId) ||
    MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(workspaceId)
  )
    return Promise.resolve(false);
  return active.convertToSingleRepo(workspaceId);
}

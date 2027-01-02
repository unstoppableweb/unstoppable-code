import type {
  ProjectApplySourceChangesRequest,
  WorkspaceApplySourceChangesRequest,
} from '@canopy/desktop-shared/types';
import { wireSourceChanges } from '../canopy-runtime/source-composition-dispatch';
import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CoreWorkspaceCompositionPromoteParamsSchema,
  CoreWorkspaceCompositionPromoteResultSchema,
  CoreWorkspaceSourceChangesApplyParamsSchema,
  CoreWorkspaceSourceChangesApplyResultSchema,
  type CoreWorkspaceSourceChangesApplyResult,
  type CoreWorkspaceCompositionPromoteResult,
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

export const DAEMON_WORKSPACE_SOURCE_REPO_INIT_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const PEER_ONLY_OPERATION = 'core.worktree.hooks.setPaused';

export interface DaemonSourceRepoInitClient {
  readonly instruction: ElectronDaemonClient['instruction'];
  readonly signal: AbortSignal;
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

export interface DaemonSourceRepoInitRouteOptions {
  readonly platform?: PlatformOperatingSystem | null;
  readonly reachable?: () => boolean;
  readonly session: () => Promise<DaemonSourceRepoInitClient>;
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback?: (reason: BackgroundServiceUnreachableReason) => void;
  readonly track?: (pending: Promise<unknown>) => void;
}

interface SourceChangeRequest {
  readonly workspaceId: string;
  readonly request:
    | WorkspaceApplySourceChangesRequest
    | ProjectApplySourceChangesRequest;
  readonly worktreeId: string;
}
interface PromoteRequest {
  workspaceId: string;
  name: string;
  expectedRevision: number;
}
export interface DaemonSourceRepoInitRoute {
  promote(
    request: PromoteRequest,
  ): Promise<CoreWorkspaceCompositionPromoteResult | null>;
  apply(
    request: SourceChangeRequest,
  ): Promise<CoreWorkspaceSourceChangesApplyResult | null>;
}

const maybeInitialized = new WeakSet<object>();

export function mayHaveBeenInitialized(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && maybeInitialized.has(error)
  );
}

function mayHaveCompleted(
  idempotencyKey: string,
  operation: string,
): CanopyOperationError {
  const error = new CanopyOperationError({
    kind: 'unavailable',
    message:
      operation === 'core.workspace.sourceChanges.apply'
        ? 'The source changes may have been saved. Check the project before trying again.'
        : 'The project may have been promoted. Check it before trying again.',
    details: { idempotencyKey },
    retry: { kind: 'after_refresh', resource: 'workspaces' },
  });
  maybeInitialized.add(error);
  return error;
}

export function createDaemonSourceRepoInitRoute(
  options: DaemonSourceRepoInitRouteOptions,
): DaemonSourceRepoInitRoute {
  const platform =
    options.platform === undefined ? hostPlatform() : options.platform;
  const selected =
    platform !== null &&
    DAEMON_WORKSPACE_SOURCE_REPO_INIT_PLATFORMS[platform] === true;

  function send<T>(
    operation: string,
    key: string,
    run: (client: DaemonSourceRepoInitClient) => Promise<T>,
  ): Promise<T | null> {
    if (!selected) return Promise.resolve(null);
    const pending = (async (): Promise<T | null> => {
      const client = await acquireDaemonSession(options, true);
      if (
        !client ||
        !client.manifest.has('operations', operation) ||
        !client.manifest.has('operations', PEER_ONLY_OPERATION)
      )
        return null;
      try {
        return await run(client);
      } catch (error) {
        const payload = payloadOf(error);
        if (payload && isDefiniteRefusal(payload)) throw error;
        throw mayHaveCompleted(key, operation);
      }
    })();
    options.track?.(pending);
    return pending;
  }
  return {
    promote(request) {
      const key = randomUUID();
      const params = CoreWorkspaceCompositionPromoteParamsSchema.parse({
        ...request,
        _meta: { idempotencyKey: key },
      });
      return send('core.workspace.composition.promote', key, async (client) => {
        const result = CoreWorkspaceCompositionPromoteResultSchema.parse(
          await client.instruction(
            'core.workspace.composition.promote',
            params,
            { signal: client.signal, metadata: { idempotencyKey: key } },
          ),
        );
        if (
          result.workspaceId !== request.workspaceId ||
          result.operation.state !== 'succeeded'
        )
          throw new Error('Unexpected promotion result.');
        return result;
      });
    },
    apply({ workspaceId, request, worktreeId }) {
      const key = randomUUID();
      const params = CoreWorkspaceSourceChangesApplyParamsSchema.parse({
        ...wireSourceChanges(workspaceId, request),
        _meta: { idempotencyKey: key },
      });
      const sourceChangeSelection = JSON.stringify({
        variant: 'projectId' in request ? 'project' : 'workspace',
        ...(request.target.mode === 'new' && { createdWorktreeId: worktreeId }),
        paths:
          'projectId' in request
            ? []
            : (request.repoAdds ?? []).map((add) => add.repoPath ?? null),
      });
      return send('core.workspace.sourceChanges.apply', key, async (client) => {
        const result = CoreWorkspaceSourceChangesApplyResultSchema.parse(
          await client.instruction(
            'core.workspace.sourceChanges.apply',
            params,
            {
              signal: client.signal,
              metadata: { idempotencyKey: key, sourceChangeSelection },
            },
          ),
        );
        if (
          result.workspaceId !== workspaceId ||
          result.worktreeId !== worktreeId ||
          result.createdWorktree !== (request.target.mode === 'new')
        )
          throw new Error('Unexpected source change result.');
        return result;
      });
    },
  };
}

let activeRoute: DaemonSourceRepoInitRoute | null = null;

export function registerDaemonSourceRepoInitRoute(
  route: DaemonSourceRepoInitRoute,
): () => void {
  activeRoute = route;
  return () => {
    if (activeRoute === route) activeRoute = null;
  };
}

export function routableSourceWrites(
  workspaceId: string,
  caller: CanopyCallerDescriptor | undefined,
): DaemonSourceRepoInitRoute | null {
  if (
    !activeRoute ||
    !isDaemonRoutableWindowCaller(caller) ||
    MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(workspaceId) ||
    !isWritableScope(workspaceId)
  )
    return null;
  return activeRoute;
}

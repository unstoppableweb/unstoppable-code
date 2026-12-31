import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CoreWorktreeBranchRenameParamsSchema,
  CoreWorktreeBranchRenameResultSchema,
  MUTATION_FENCE_RESERVED_WORKSPACE_IDS,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import { isDaemonRoutableWindowCaller } from '../canopy-runtime/daemon-routable-caller';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import { isWritableScope } from './read-only-scope';
import {
  WorktreeBranchRenameRefusedError,
  type WorktreeBranchRenameOutcome,
  type WorktreeBranchRenameRefusal,
  type WorktreeBranchRenameRequest,
} from './worktree-branch-rename';

export const DAEMON_BRANCH_RENAME_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

const BRANCH_RENAME = 'core.worktree.branch.rename';

export interface DaemonBranchRenameClient {
  readonly instruction: ElectronDaemonClient['instruction'];
  readonly signal: AbortSignal;
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

export interface DaemonBranchRenameRouteOptions {
  readonly platform?: PlatformOperatingSystem | null;
  readonly reachable?: () => boolean;
  readonly session: () => Promise<DaemonBranchRenameClient>;
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback?: (reason: BackgroundServiceUnreachableReason) => void;
  readonly afterWrite: (workspaceId: string) => Promise<void>;
  readonly track?: (pending: Promise<unknown>) => void;
}

export interface DaemonBranchRenameRoute {
  run(
    params: ReturnType<typeof CoreWorktreeBranchRenameParamsSchema.parse>,
  ): Promise<WorktreeBranchRenameOutcome | undefined>;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

function payloadOf(error: unknown): CanopyErrorPayload | null {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : null;
}

export const BRANCH_RENAME_DAEMON_UNAVAILABLE_CODE =
  'core.worktree.branchRename.daemonUnavailable';

function daemonUnavailable(
  idempotencyKey: string,
  reason: BackgroundServiceUnreachableReason | 'latched',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: BRANCH_RENAME_DAEMON_UNAVAILABLE_CODE,
    message: 'The background service is unavailable. Try again.',
    details: { idempotencyKey, reason, effects: 'none' },
    retry: { kind: 'same_idempotency_key' },
  });
}

export const BRANCH_RENAME_OUTCOME_UNKNOWN_CODE =
  'core.worktree.branchRename.outcomeUnknown';

function mayHaveCompleted(idempotencyKey: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: BRANCH_RENAME_OUTCOME_UNKNOWN_CODE,
    message:
      'The branch rename may have completed. Check this branch before trying again.',
    details: { idempotencyKey, effects: 'unknown' },
    retry: { kind: 'same_idempotency_key' },
  });
}

const BRANCH_RENAME_REFUSAL_REASONS: readonly WorktreeBranchRenameRefusal[] = [
  'read-only-scope',
  'invalid-branch-name',
  'branch-unavailable',
  'checkout-unavailable',
  'not-found',
];

function isBranchRenameRefusal(
  reason: string,
): reason is WorktreeBranchRenameRefusal {
  return BRANCH_RENAME_REFUSAL_REASONS.some((refusal) => refusal === reason);
}

const BRANCH_RENAME_REFUSAL_CODES: Readonly<
  Record<string, WorktreeBranchRenameRefusal>
> = {
  'worker.git.branch.invalidName': 'invalid-branch-name',
  'worker.git.branch.nameUnavailable': 'branch-unavailable',
  'worker.git.branch.scopeUnsupported': 'checkout-unavailable',
  'core.worktree.notFound': 'not-found',
  'core.workspace.notFound': 'not-found',
  'core.worktree.readOnly': 'read-only-scope',
  'core.workspace.readOnly': 'read-only-scope',
};

function branchRenameRefusal(
  payload: CanopyErrorPayload,
): WorktreeBranchRenameRefusedError | undefined {
  const { details } = payload;
  const reason =
    details !== null &&
    typeof details === 'object' &&
    !Array.isArray(details) &&
    typeof details.reason === 'string'
      ? details.reason
      : undefined;
  if (reason !== undefined && isBranchRenameRefusal(reason))
    return new WorktreeBranchRenameRefusedError(reason, payload.message);
  const { code } = payload;
  if (typeof code === 'string') {
    const refusal = BRANCH_RENAME_REFUSAL_CODES[code];
    if (refusal !== undefined)
      return new WorktreeBranchRenameRefusedError(refusal, payload.message);
  }
  return undefined;
}

const DEFINITE_PRE_EFFECT_KINDS: ReadonlySet<CanopyErrorPayload['kind']> =
  new Set([
    'invalid_argument',
    'unauthenticated',
    'permission_denied',
    'not_found',
    'already_exists',
    'conflict',
    'failed_precondition',
    'capability_unavailable',
  ]);

function isDefinitePreEffectRefusal(payload: CanopyErrorPayload): boolean {
  if (payload.code === 'core.worktree.recoveryRequired') return false;
  return (
    DEFINITE_PRE_EFFECT_KINDS.has(payload.kind) &&
    payload.retry.kind !== 'same_idempotency_key'
  );
}

export function createDaemonBranchRenameRoute(
  options: DaemonBranchRenameRouteOptions,
): DaemonBranchRenameRoute {
  const platform =
    options.platform === undefined ? hostPlatform() : options.platform;
  const selected =
    platform !== null && DAEMON_BRANCH_RENAME_PLATFORMS[platform] === true;
  return {
    async run(params) {
      if (!selected) return undefined;
      const key = params._meta.idempotencyKey;
      if (options.reachable?.() === false)
        throw daemonUnavailable(key, 'latched');
      let client: DaemonBranchRenameClient;
      try {
        client = await options.session();
      } catch (error) {
        const reason = options.unreachableReason(error);
        if (reason === null) throw error;
        options.onFallback?.(reason);
        throw daemonUnavailable(key, reason);
      }
      if (!client.manifest.has('operations', BRANCH_RENAME)) return undefined;
      const pending = (async (): Promise<WorktreeBranchRenameOutcome> => {
        let answer: unknown;
        try {
          answer = await client.instruction(BRANCH_RENAME, params, {
            signal: client.signal,
          });
        } catch (error) {
          const payload = payloadOf(error);
          const refused = payload && branchRenameRefusal(payload);
          if (refused) throw refused;
          if (
            payload !== null &&
            payload.code === 'core.worktree.recoveryRequired'
          ) {
            await options.afterWrite(params.workspaceId);
            throw new CanopyOperationError(payload);
          }
          if (
            payload === null ||
            client.signal.aborted ||
            !isDefinitePreEffectRefusal(payload)
          ) {
            await options.afterWrite(params.workspaceId);
            throw mayHaveCompleted(key);
          }
          throw new CanopyOperationError(payload);
        }
        await options.afterWrite(params.workspaceId);
        const parsed = CoreWorktreeBranchRenameResultSchema.safeParse(answer);
        const branchName = parsed.success
          ? parsed.data.branchName
          : params.branchName;
        return { branchName, worktree: null };
      })();
      options.track?.(pending);
      return pending;
    },
  };
}

let active: DaemonBranchRenameRoute | null = null;

export function registerDaemonBranchRenameRoute(
  route: DaemonBranchRenameRoute,
): () => void {
  active = route;
  return (): void => {
    if (active === route) active = null;
  };
}

export type BranchRenameRouteCaller = CanopyCallerDescriptor;

export async function routeWorktreeBranchRename(
  request: WorktreeBranchRenameRequest,
  routeCaller?: BranchRenameRouteCaller,
): Promise<WorktreeBranchRenameOutcome | undefined> {
  if (
    !isDaemonRoutableWindowCaller(routeCaller) ||
    !isWritableScope(request.workspaceId) ||
    MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(request.workspaceId)
  )
    return undefined;
  const params = CoreWorktreeBranchRenameParamsSchema.safeParse({
    workspaceId: request.workspaceId,
    worktreeId: request.worktreeId,
    ...(request.repoId !== undefined && { repoId: request.repoId }),
    branchName: request.newBranchName,
    ...(request.expectedRevision !== undefined && {
      expectedRevision: request.expectedRevision,
    }),
    _meta: { idempotencyKey: request.idempotencyKey ?? randomUUID() },
  });
  if (!params.success) return undefined;
  if (!active)
    throw daemonUnavailable(
      params.data._meta.idempotencyKey,
      'host_unavailable',
    );
  return active.run(params.data);
}

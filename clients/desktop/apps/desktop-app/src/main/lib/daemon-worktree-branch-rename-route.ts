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

/**
 * `core.worktree.branch.rename` from Electron main to the daemon (CAN-3820).
 * The daemon serves it to this app's own proven peer only, never a window.
 * On a selected host, main sends each unwired rename on its own session; a
 * host that isn't selected or a daemon that doesn't offer the operation keeps
 * the rename in process. A daemon latched or found unreachable before the
 * send fails closed (CAN-9913 PR 7.11e, Ruling 17:00 option b): the rename is
 * refused as `unavailable` with its idempotency key and nothing runs in
 * process. Nothing falls back after the send: a lost answer is refused as
 * "may have completed". Main runs its list effects itself when a routed rename lands
 * or its outcome is unknown, and never after no change or a refusal.
 */

/**
 * Which hosts send branch renames to the daemon. Windows too (CAN-9905):
 * main is the proven desktop peer there (CAN-5771 D19), and the rename's Git
 * effect runs on the daemon's Git write host, which serves Windows.
 */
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
  /** Test-only; production reads the host's platform. */
  readonly platform?: PlatformOperatingSystem | null;
  /**
   * False while the daemon is latched unreachable: no attach is tried and the
   * rename is refused as `unavailable`.
   */
  readonly reachable?: () => boolean;
  /** Main's own session; throws an unreachable daemon as such. */
  readonly session: () => Promise<DaemonBranchRenameClient>;
  /** Why an error means no daemon was reached, or null. */
  readonly unreachableReason: (
    error: unknown,
  ) => BackgroundServiceUnreachableReason | null;
  readonly onFallback?: (reason: BackgroundServiceUnreachableReason) => void;
  /** Main's list effects for a routed rename that landed or may have. */
  readonly afterWrite: (workspaceId: string) => Promise<void>;
  /** Called with each routed rename's settlement, so shutdown can wait for it. */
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

/**
 * Main's own pre-send refusal (CAN-9913 PR 7.11e). It never crosses the wire
 * (a projected IPC call rethrows the host's own error), so the operation's
 * declared codes don't list it. The IPC boundary presents it as
 * `external.background_service_unavailable`.
 */
export const BRANCH_RENAME_DAEMON_UNAVAILABLE_CODE =
  'core.worktree.branchRename.daemonUnavailable';

/**
 * No daemon was reached before the send, so nothing was renamed: the rename is
 * refused (never run in process) and may be retried with the same key.
 */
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

/**
 * Main's code for a rename it sent without a definite answer (CAN-10399),
 * which the IPC boundary presents as `external.worktree_branch_rename_maybe_done`.
 * Like the outage code, it never crosses the wire.
 */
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

/**
 * A branch rename refusal, typed as the in-process boundary types it.
 * Daemon-routed renames arrive with `details.reason` from
 * `toCoreLifecycleWireError` (`refusalPayload` / `metadata-wire-errors`),
 * while wire codes cover payloads without `details.reason` (including
 * `core.workspace.notFound` and raw worker git codes). Checking
 * `details.reason` first preserves distinct refusal reasons that share a
 * wire code (such as `branch-unavailable` and `checkout-unavailable` under
 * `core.worktree.invalidState`).
 */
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

/**
 * Error kinds that prove the daemon refused before mutating Git, unless the
 * payload names post-Git `core.worktree.recoveryRequired` or asks for a
 * `same_idempotency_key` retry. `internal`, `cancelled`, `deadline_exceeded`,
 * `unavailable`, and `resource_exhausted` leave the outcome unknown.
 */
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

/** Constructing the route makes no daemon contact. */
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
            // Git may have renamed the branch before the metadata commit
            // failed or an earlier attempt was interrupted: refresh list
            // effects while preserving the recoveryRequired payload.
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

/** The caller behind an unwired branch rename, when main knows it. */
export type BranchRenameRouteCaller = CanopyCallerDescriptor;

/**
 * An unwired rename on the registered route: the daemon's outcome, or
 * undefined to run it in process. A latched or unreachable daemon rejects
 * with `unavailable` instead (CAN-9913 PR 7.11e).
 */
export function routeWorktreeBranchRename(
  request: WorktreeBranchRenameRequest,
  routeCaller?: BranchRenameRouteCaller,
): Promise<WorktreeBranchRenameOutcome | undefined> {
  if (
    !active ||
    !isDaemonRoutableWindowCaller(routeCaller) ||
    !isWritableScope(request.workspaceId) ||
    MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(request.workspaceId)
  )
    return Promise.resolve(undefined);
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
  if (!params.success) return Promise.resolve(undefined);
  return active.run(params.data);
}

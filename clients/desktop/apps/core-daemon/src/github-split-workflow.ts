import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  CORE_PULL_REQUEST_SPLIT_WORKFLOW_OPERATIONS,
  createCorePullRequestSplitWorkflowModule,
  createSplitWorkflowCoordinator,
  type SplitWorkflowCoordinator,
  type SplitWorkflowCoordinatorOptions,
  type SplitWorkflowHostCoordination,
  type SplitWorkflowHostReservation,
} from '@canopy/core-runtime/node/github/split-workflow';
import { CORE_PULL_REQUEST_SPLIT_WORKFLOW_GRANTS } from '@canopy/protocol/canopy-core';
import type { MutationFenceRegistry } from './mutation-fence';

export { CORE_PULL_REQUEST_SPLIT_WORKFLOW_OPERATIONS };
export type { SplitWorkflowHostCoordination };

/** Only the launching desktop's proven peer receives these grants (`connectionCaller`). */
export const CORE_PULL_REQUEST_SPLIT_WORKFLOW_CALLER_GRANTS = [
  CORE_PULL_REQUEST_SPLIT_WORKFLOW_GRANTS.read,
  CORE_PULL_REQUEST_SPLIT_WORKFLOW_GRANTS.write,
] as const;

export interface DaemonGitHubSplitWorkflowHandle {
  readonly module: RuntimeModule;
  readonly coordinator: SplitWorkflowCoordinator;
}

/**
 * Per-data-root host coordination override registry (used by daemon suites
 * that inject deterministic barriers or fake host probes). Takes precedence
 * over the default production `mutationFence`-backed coordination.
 */
const registeredHostCoordination = new Map<
  string,
  SplitWorkflowHostCoordination
>();

/**
 * Registers a `SplitWorkflowHostCoordination` override for a daemon's
 * canonical `dataRoot`. Returns an idempotent undo that removes only this
 * registration.
 */
export function registerDaemonSplitWorkflowHostCoordination(
  dataRoot: string,
  coordination: SplitWorkflowHostCoordination,
): () => void {
  const previous = registeredHostCoordination.get(dataRoot);
  registeredHostCoordination.set(dataRoot, coordination);
  return (): void => {
    if (registeredHostCoordination.get(dataRoot) !== coordination) return;
    if (previous === undefined) {
      registeredHostCoordination.delete(dataRoot);
    } else {
      registeredHostCoordination.set(dataRoot, previous);
    }
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Production `SplitWorkflowHostCoordination` backed by the daemon's
 * `MutationFenceRegistry` and supervised `worker.pipeline` host:
 * - `start` verifies the launching desktop owner's `splitLock` fence is held
 *   on `canonicalKey` (and no `archive`/`autoDelete`/`dataCleanup` hold
 *   conflicts) before committing daemon split state.
 * - Unlocked `discard` acquires an in-flight `mutationFence.admit` fence on
 *   `canonicalKey` across `lstat`, split-map read, and `unlink` so concurrent
 *   `splitLock`/`archive`/`autoDelete` publishes cannot race it.
 * - `isExecutionRunning` queries the daemon's supervised pipeline host for
 *   live `pending`/`running`/`paused` execution handles.
 */
export function createDaemonSplitWorkflowHostCoordination(options: {
  readonly authorityId: string;
  readonly mutationFence: Pick<MutationFenceRegistry, 'admit' | 'assertHeld'>;
  readonly getPipelines: () => RuntimeModule | undefined;
}): SplitWorkflowHostCoordination {
  return {
    probeBlockers: () => ({}),
    acquireReservation: ({
      workspaceId,
      worktreeId,
      canonicalKey,
      purpose,
    }): SplitWorkflowHostReservation => {
      if (purpose === 'discard') {
        try {
          const release = options.mutationFence.admit(
            canonicalKey,
            undefined,
            'fence',
          );
          return { release };
        } catch (error) {
          throw new CanopyOperationError(
            {
              kind: 'failed_precondition',
              code: 'core.pullRequest.splitWorkflow.unavailable',
              message:
                error instanceof Error
                  ? error.message
                  : 'Cannot discard the split map while the worktree mutation fence refuses writes.',
              details: {
                workspaceId,
                worktreeId,
                reason: 'mutation-fence-refused',
              },
              retry: { kind: 'never' },
            },
            error,
          );
        }
      }

      try {
        options.mutationFence.assertHeld(canonicalKey, 'splitLock');
      } catch (error) {
        throw new CanopyOperationError(
          {
            kind: 'failed_precondition',
            code: 'core.pullRequest.splitWorkflow.unavailable',
            message:
              error instanceof Error
                ? error.message
                : 'The worktree split lock fence is not confirmed on core-daemon.',
            details: {
              workspaceId,
              worktreeId,
              reason: 'split-lock-fence-not-held',
            },
            retry: { kind: 'never' },
          },
          error,
        );
      }
      return { release: (): void => undefined };
    },
    isExecutionRunning: async (executionId, bounds): Promise<boolean> => {
      const pipelines = options.getPipelines();
      const getExecution =
        pipelines?.handlers.queries['worker.pipeline.execution.get'];
      if (!getExecution) return false;
      const context: CanopyHandlerContext = {
        requestId: randomUUID(),
        caller: {
          principalId: 'canopy-core-daemon',
          clientInstanceId: 'core-daemon:pr-split-workflow',
          authorityId: options.authorityId,
          interfaceKind: 'desktop',
          grants: ['worker.pipeline.read'],
        },
        signal: bounds?.signal ?? new AbortController().signal,
        metadata: {},
      };
      try {
        const result: unknown = await getExecution({ executionId }, context);
        if (!isRecord(result) || !isRecord(result.execution)) return false;
        const status = result.execution.status;
        return (
          status === 'pending' || status === 'running' || status === 'paused'
        );
      } catch (error) {
        if (
          error instanceof CanopyOperationError &&
          error.payload.kind === 'not_found'
        ) {
          return false;
        }
        throw error;
      }
    },
  };
}

/**
 * Pull request split workflow coordination and lockdown operations on
 * core-daemon (CAN-9912 L6): serves `lockState.get`, `start`, `approve`,
 * `cancel`, `exit` and `discard` on macOS, Linux and Windows for the launching
 * desktop's proven peer.
 */
export function createDaemonGitHubSplitWorkflow(
  options: SplitWorkflowCoordinatorOptions & {
    planInputs?: Parameters<typeof createCorePullRequestSplitWorkflowModule>[1];
  },
): DaemonGitHubSplitWorkflowHandle {
  const { hostCoordination, getHostCoordination, ...rest } = options;
  const coordinator = createSplitWorkflowCoordinator({
    ...rest,
    getHostCoordination: () =>
      registeredHostCoordination.get(options.dataRoot) ??
      getHostCoordination?.() ??
      hostCoordination,
  });
  return {
    coordinator,
    module: createCorePullRequestSplitWorkflowModule(
      coordinator,
      options.planInputs,
    ),
  };
}

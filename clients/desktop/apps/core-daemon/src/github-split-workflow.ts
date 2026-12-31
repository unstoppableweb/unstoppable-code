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
import {
  worktreeFenceKey,
  type WorktreeRootLookup,
} from '@canopy/core-runtime/node';
import {
  chatCheckoutScope,
  type DaemonChatSplitLockScope,
} from './chat-turn-split-lock';
import type { MutationFenceRegistry } from './mutation-fence';

export { CORE_PULL_REQUEST_SPLIT_WORKFLOW_OPERATIONS };
export type { SplitWorkflowHostCoordination };

export const CORE_PULL_REQUEST_SPLIT_WORKFLOW_CALLER_GRANTS = [
  CORE_PULL_REQUEST_SPLIT_WORKFLOW_GRANTS.read,
  CORE_PULL_REQUEST_SPLIT_WORKFLOW_GRANTS.write,
] as const;

export interface DaemonGitHubSplitWorkflowHandle {
  readonly module: RuntimeModule;
  readonly coordinator: SplitWorkflowCoordinator;
}

const registeredHostCoordination = new Map<
  string,
  SplitWorkflowHostCoordination
>();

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

export function createDaemonSplitWorkflowHostCoordination(options: {
  readonly authorityId: string;
  readonly mutationFence: Pick<MutationFenceRegistry, 'admit' | 'assertHeld'>;
  readonly getPipelines: () => RuntimeModule | undefined;
  readonly lookupWorktreeRoot: WorktreeRootLookup;
  readonly getChatScopes: () => readonly DaemonChatSplitLockScope[];
}): SplitWorkflowHostCoordination {
  return {
    probeBlockers: async (_projectId, _worktreeId, canonicalKey) => {
      const checked = new Set<string>();
      for (const scope of options.getChatScopes()) {
        const id = JSON.stringify([scope.projectId, scope.worktreeId]);
        if (checked.has(id)) continue;
        checked.add(id);
        const checkout = chatCheckoutScope(scope);
        if (!checkout) continue;
        const key = await worktreeFenceKey(
          checkout.projectId,
          checkout.worktreeId,
          options.lookupWorktreeRoot,
        );
        if (key === canonicalKey) return { activeChat: true };
      }
      return { activeChat: false };
    },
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

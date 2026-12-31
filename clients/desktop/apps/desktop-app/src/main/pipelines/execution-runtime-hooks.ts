import type { BrowserWindow } from 'electron';
import { randomUUID } from 'node:crypto';
import type {
  ExecutionLifecycleHooks,
  PipelineStepNotification,
  StepPostProcessContext,
} from '@canopy/execution-engine/node/pipelines/executor/types';
import type { HookRunCause } from '@canopy/protocol/canopy-core';
import { getExecutionAccounting } from '../execution-accounting';
import {
  finishPipelineExecutionTelemetry,
  reportPipelinePersistFailure,
  startPipelineExecutionTelemetry,
} from './instrumentation';
import { showOsNotification } from '../ipc/os-notifications';
import { isSpaceNotificationDeliverable } from '../lib/space-notification-gate';

export function createDesktopLifecycleHooks(): ExecutionLifecycleHooks {
  const settled = new Set<string>();
  const awake = new Map<string, () => void>();

  return {
    onExecutionStart: (state): void => {
      awake.get(state.id)?.();
      awake.set(
        state.id,
        getExecutionAccounting().keepAwake('pipeline', state.id),
      );
      startPipelineExecutionTelemetry(state);
    },
    onExecutionSettled: (state): void => {
      if (settled.has(state.id)) {
        return;
      }
      settled.add(state.id);
      finishPipelineExecutionTelemetry(state);
      reportPipelinePersistFailure(state);
      awake.get(state.id)?.();
      awake.delete(state.id);
    },
  };
}

export interface GitCommitPushRepoOutput {
  repoId?: string;
  repoName?: string;
  repoPath?: string;
  status?: string;
  error?: string;
  failurePhase?: string;
  precommitFailureError?: string;
  commitMessage?: string;
}

export function readGitCommitPushResults(
  outputs: Readonly<Record<string, string>> | undefined,
): GitCommitPushRepoOutput[] | null {
  const rawResults = outputs?.results_json;
  if (!rawResults) {
    return null;
  }

  try {
    const parsed: unknown = JSON.parse(rawResults);
    if (!Array.isArray(parsed)) {
      return null;
    }
    return parsed.filter(
      (entry): entry is GitCommitPushRepoOutput =>
        typeof entry === 'object' && entry !== null,
    );
  } catch {
    return null;
  }
}

export async function firePrecommitFailureHooks(args: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly results: readonly GitCommitPushRepoOutput[];
  readonly cause?: HookRunCause;
  readonly getWindow?: () => BrowserWindow | null;
}): Promise<void> {
  const failedCommitResults = args.results.filter(
    (result) =>
      result.status === 'failed' &&
      result.failurePhase === 'commit' &&
      typeof result.repoPath === 'string' &&
      typeof result.repoName === 'string',
  );

  if (failedCommitResults.length === 0) {
    return;
  }

  const { triggerWorktreePrecommitFailureHook } =
    await import('../lib/worktree-precommit-failure-hook');

  await Promise.all(
    failedCommitResults.map((result) =>
      triggerWorktreePrecommitFailureHook({
        projectId: args.projectId,
        worktreeId: args.worktreeId,
        repo: {
          repoPath: result.repoPath ?? '',
          repoId: result.repoId,
          repoName: result.repoName ?? '',
        },
        error: result.precommitFailureError ?? result.error ?? '',
        commitMessage: result.commitMessage,
        ...(args.cause ? { cause: args.cause } : {}),
        getWindow: args.getWindow,
      }).catch(() => {}),
    ),
  );
}

export function deliverPipelineStepNotifications(
  notifications: readonly PipelineStepNotification[],
  scope: { projectId?: string; worktreeId?: string },
  getWindow?: () => BrowserWindow | null,
): void {
  if (
    scope.projectId &&
    scope.worktreeId &&
    !isSpaceNotificationDeliverable(
      { projectId: scope.projectId, worktreeId: scope.worktreeId },
      'routine',
    )
  )
    return;
  for (const notification of notifications) {
    showOsNotification(
      {
        id: `pipeline-${randomUUID()}`,
        title: notification.title,
        body: notification.body,
      },
      () => getWindow?.() ?? null,
    );
  }
}

export function createDesktopStepPostProcess(
  getWindow?: () => BrowserWindow | null,
): (ctx: StepPostProcessContext) => Promise<void> {
  return async (ctx) => {
    deliverPipelineStepNotifications(ctx.notifications ?? [], ctx, getWindow);

    if (
      ctx.step.uses !== 'builtin/git-commit-push' ||
      !ctx.projectId ||
      !ctx.worktreeId
    ) {
      return;
    }

    await firePrecommitFailureHooks({
      projectId: ctx.projectId,
      worktreeId: ctx.worktreeId,
      results: readGitCommitPushResults(ctx.outputs) ?? [],
      getWindow,
    });
  };
}

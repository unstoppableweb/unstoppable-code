import type {
  InitiatedWorkEngine,
  InitiatedWorkGateCheck,
  InitiatedWorkRunControl,
  LiveInitiatedWorkRun,
} from '@canopy/core-runtime/node/initiated-work';
import { codeGraphBuildRefusalOf } from '@canopy/core-runtime/node/code-graph';
import {
  INITIATED_WORK_CODE_GRAPH_SCHEDULER_SOURCE,
  WORKER_CODE_GRAPH_GRANTS,
  type CanopyCallerDescriptor,
  type InitiatedWorkCodeGraphBuildOriginContext,
  type InitiatedWorkRunResult,
  type WorkerCodeGraphBackgroundBuild,
} from '@canopy/protocol/canopy-core';
import {
  getActiveDesktopRuntimeIfAccepting,
  type DesktopCanopyDispatcher,
} from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { withDaemonCodeGraphRoute } from './daemon-code-graph-route-context';
import { selectDaemonCodeGraphForMain } from './daemon-code-graph-route';

const SCHEDULED_BUILDS_CALLER: CanopyCallerDescriptor = {
  principalId: 'desktop-code-graph-scheduler',
  clientInstanceId: 'desktop-main',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [WORKER_CODE_GRAPH_GRANTS.write],
};

export type ScheduledCodeGraphBuildRuntime = Pick<
  DesktopCanopyDispatcher,
  'instruction' | 'initiatedWork'
>;

function activeRuntime(): ScheduledCodeGraphBuildRuntime | null {
  return getActiveDesktopRuntimeIfAccepting();
}

export interface ScheduledCodeGraphBuild {
  projectId: string;
  worktreeId: string;
  trigger: Exclude<WorkerCodeGraphBackgroundBuild['trigger'], 'summary-repair'>;
  refreshSource: string;
  observedFingerprint: string;
  observedFingerprintMs: number;
  available(): boolean;
  canceled(): boolean;
}

export type ScheduledCodeGraphBuildOutcome =
  | InitiatedWorkRunResult['status']
  | 'skipped'
  | 'cancelled'
  | 'refused'
  | 'not-started';

function targetKey(projectId: string, worktreeId: string): string {
  return `code-graph\0${projectId}\0${worktreeId}`;
}

function isScheduledBuildRun(run: LiveInitiatedWorkRun, key: string): boolean {
  return (
    run.targetKey === key &&
    run.origin.kind === 'system' &&
    run.origin.sourceId === INITIATED_WORK_CODE_GRAPH_SCHEDULER_SOURCE
  );
}

function gates(build: ScheduledCodeGraphBuild): InitiatedWorkGateCheck[] {
  return [
    {
      gate: 'pause',
      check: () =>
        build.available()
          ? { decision: 'passed' }
          : {
              decision: 'skipped',
              message: 'Code graph generation is off for this project.',
            },
    },
    {
      gate: 'deletionFence',
      check: () =>
        build.canceled()
          ? {
              decision: 'skipped',
              message: "This worktree's graph builds were canceled.",
            }
          : { decision: 'passed' },
    },
  ];
}

async function execute(
  runtime: ScheduledCodeGraphBuildRuntime,
  build: ScheduledCodeGraphBuild,
  control: InitiatedWorkRunControl,
): Promise<InitiatedWorkRunResult['status']> {
  if (control.signal.aborted) throw new Error('The run was cancelled.');
  try {
    await withDaemonCodeGraphRoute(
      selectDaemonCodeGraphForMain(build.projectId),
      () =>
        runtime.instruction(
          'worker.codeGraph.build',
          {
            graphScope: {
              kind: 'worktree',
              workspaceId: build.projectId,
              worktreeId: build.worktreeId,
              mode: 'incremental',
              background: {
                trigger: build.trigger,
                observedFingerprint: {
                  value: build.observedFingerprint,
                  observedMs: Math.max(
                    0,
                    Math.round(build.observedFingerprintMs),
                  ),
                },
              },
            },
          },
          {
            caller: SCHEDULED_BUILDS_CALLER,
            metadata: { idempotencyKey: control.operationId },
          },
        ),
    );
    return 'succeeded';
  } catch (error) {
    if (control.signal.aborted) throw error;
    const refusal = codeGraphBuildRefusalOf(error);
    if (refusal?.code === 'worker.codeGraph.buildTimedOut') return 'timedOut';
    if (
      refusal?.code === 'worker.codeGraph.unavailable' ||
      refusal?.code === 'worker.codeGraph.buildCanceled'
    )
      return 'stopped';
    return 'failed';
  }
}

export async function startScheduledCodeGraphBuild(
  build: ScheduledCodeGraphBuild,
): Promise<ScheduledCodeGraphBuildOutcome> {
  const runtime = activeRuntime();
  if (runtime === null) return 'not-started';
  const engine: InitiatedWorkEngine = runtime.initiatedWork;
  const context: InitiatedWorkCodeGraphBuildOriginContext = {
    trigger: build.trigger,
    refreshSource: build.refreshSource,
  };
  try {
    const submission = await engine.submit({
      origin: {
        kind: 'system',
        sourceId: INITIATED_WORK_CODE_GRAPH_SCHEDULER_SOURCE,
        context,
      },
      owner: { kind: 'system', id: LOCAL_DESKTOP_AUTHORITY_ID },
      scope: { workspaceId: build.projectId, worktreeId: build.worktreeId },
      targetKey: targetKey(build.projectId, build.worktreeId),
      gates: gates(build),
      execute: async (control) => {
        const startedAt = Date.now();
        const status = await execute(runtime, build, control);
        return {
          value: status,
          result: {
            status,
            exitCode: null,
            durationMs: Math.max(0, Date.now() - startedAt),
          },
        };
      },
    });
    switch (submission.disposition) {
      case 'ran':
        return submission.cancelled ? 'cancelled' : submission.value;
      case 'skipped':
      case 'refused':
      case 'cancelled':
        return submission.disposition;
      case 'duplicate':
      case 'held':
        return 'not-started';
    }
  } catch {
    return 'failed';
  }
}

export function cancelScheduledCodeGraphBuilds(
  projectId: string,
  worktreeId: string,
  reason: string,
): void {
  const runtime = activeRuntime();
  if (runtime === null) return;
  const key = targetKey(projectId, worktreeId);
  void runtime.initiatedWork
    .cancelWhere((run) => isScheduledBuildRun(run, key), {
      requestedBy: SCHEDULED_BUILDS_CALLER.principalId,
      reason,
    })
    .catch(() => undefined);
}

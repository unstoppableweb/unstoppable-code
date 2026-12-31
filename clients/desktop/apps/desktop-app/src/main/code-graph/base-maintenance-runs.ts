import type {
  InitiatedWorkEngine,
  InitiatedWorkGateCheck,
  InitiatedWorkRunControl,
  LiveInitiatedWorkRun,
} from '@canopy/core-runtime/node/initiated-work';
import { codeGraphBuildRefusalOf } from '@canopy/core-runtime/node/code-graph';
import {
  INITIATED_WORK_CODE_GRAPH_BASE_MAINTENANCE_SOURCE,
  WORKER_CODE_GRAPH_GRANTS,
  type CanopyCallerDescriptor,
  type InitiatedWorkCodeGraphBaseMaintenanceOriginContext,
  type InitiatedWorkRunResult,
  type WorkerCodeGraphBuildResult,
} from '@canopy/protocol/canopy-core';
import {
  getActiveDesktopRuntimeIfAccepting,
  type DesktopCanopyDispatcher,
} from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import type { SidebarItem } from '@canopy/desktop-shared/types';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/desktop-shared/types';
import { isCodeGraphAvailableForWorkspace } from '../lib/code-graph-availability';
import { recordRealisticStartupPerformanceEvent } from '../lib/realistic-startup-performance';

interface DesiredBaseWorkspace {
  workspaceId: string;
  repositories: { repoId: string; repoPath: string }[];
}

const BASE_MAINTENANCE_CALLER: CanopyCallerDescriptor = {
  principalId: 'desktop-code-graph-base-maintenance',
  clientInstanceId: 'desktop-main',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [WORKER_CODE_GRAPH_GRANTS.write],
};

export type BaseMaintenanceRuntime = Pick<
  DesktopCanopyDispatcher,
  'instruction' | 'initiatedWork'
>;

export interface BaseMaintenanceRun {
  workspaceId: string;
  repositoryCount: number;
  available(): boolean;
  stopped(): boolean;
}

export type BaseMaintenanceOutcome =
  | InitiatedWorkRunResult['status']
  | 'skipped'
  | 'cancelled'
  | 'refused'
  | 'not-started';

function targetKey(workspaceId: string): string {
  return `code-graph-base\0${workspaceId}`;
}

function isBaseMaintenanceRun(run: LiveInitiatedWorkRun): boolean {
  return (
    run.origin.kind === 'system' &&
    run.origin.sourceId === INITIATED_WORK_CODE_GRAPH_BASE_MAINTENANCE_SOURCE
  );
}

function gates(run: BaseMaintenanceRun): InitiatedWorkGateCheck[] {
  return [
    {
      gate: 'pause',
      check: () =>
        run.available()
          ? { decision: 'passed' }
          : {
              decision: 'skipped',
              message: 'Code graph generation is off for this project.',
            },
    },
    {
      gate: 'deletionFence',
      check: () =>
        run.stopped()
          ? {
              decision: 'skipped',
              message: 'Code graph base maintenance is shutting down.',
            }
          : { decision: 'passed' },
    },
  ];
}

function statusOf(
  result: WorkerCodeGraphBuildResult,
): InitiatedWorkRunResult['status'] {
  if (result.kind !== 'workspace_base') return 'failed';
  const outcomes = result.repositories.map(({ outcome }) => outcome);
  if (outcomes.every((outcome) => outcome === 'built')) return 'succeeded';
  if (outcomes.includes('failed')) return 'failed';
  if (outcomes.includes('timed_out')) return 'timedOut';
  return 'stopped';
}

async function execute(
  runtime: BaseMaintenanceRuntime,
  run: BaseMaintenanceRun,
  control: InitiatedWorkRunControl,
): Promise<InitiatedWorkRunResult['status']> {
  if (control.signal.aborted) throw new Error('The run was cancelled.');
  try {
    const result = await runtime.instruction(
      'worker.codeGraph.build',
      {
        graphScope: {
          kind: 'workspace_base',
          workspaceId: run.workspaceId,
          background: { trigger: 'maintenance' },
        },
      },
      {
        caller: BASE_MAINTENANCE_CALLER,
        metadata: { idempotencyKey: control.operationId },
      },
    );
    return statusOf(result);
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

export async function runCodeGraphBaseMaintenance(
  run: BaseMaintenanceRun,
): Promise<BaseMaintenanceOutcome> {
  const runtime: BaseMaintenanceRuntime | null =
    getActiveDesktopRuntimeIfAccepting();
  if (runtime === null) return 'not-started';
  const engine: InitiatedWorkEngine = runtime.initiatedWork;
  const context: InitiatedWorkCodeGraphBaseMaintenanceOriginContext = {
    trigger: 'maintenance',
    repositoryCount: run.repositoryCount,
  };
  try {
    const submission = await engine.submit({
      origin: {
        kind: 'system',
        sourceId: INITIATED_WORK_CODE_GRAPH_BASE_MAINTENANCE_SOURCE,
        context,
      },
      owner: { kind: 'system', id: LOCAL_DESKTOP_AUTHORITY_ID },
      scope: { workspaceId: run.workspaceId },
      targetKey: targetKey(run.workspaceId),
      gates: gates(run),
      execute: async (control) => {
        const startedAt = Date.now();
        const status = await execute(runtime, run, control);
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

export function cancelCodeGraphBaseMaintenance(reason: string): void {
  const runtime = getActiveDesktopRuntimeIfAccepting();
  if (runtime === null) return;
  void runtime.initiatedWork
    .cancelWhere(isBaseMaintenanceRun, {
      requestedBy: BASE_MAINTENANCE_CALLER.principalId,
      reason,
    })
    .catch(() => undefined);
}

const desiredWorkspaces = new Map<string, DesiredBaseWorkspace>();
let started = false;
let stopped = false;
let dirty = false;
let cyclePromise: Promise<void> | null = null;
let cycleTimer: NodeJS.Timeout | null = null;
let periodicTimer: NodeJS.Timeout | null = null;
const MAINTENANCE_INTERVAL_MS = 15 * 60 * 1000;
const MAINTENANCE_MAX_INTERVAL_MS = 2 * 60 * 60 * 1000;
const MAINTENANCE_IDLE_RATIO = 9;
const MAINTENANCE_START_DELAY_MS = 10_000;

function nextMaintenanceDelayMs(cycleDurationMs: number): number {
  return Math.min(
    MAINTENANCE_MAX_INTERVAL_MS,
    Math.max(MAINTENANCE_INTERVAL_MS, cycleDurationMs * MAINTENANCE_IDLE_RATIO),
  );
}

async function runMaintenanceCycle(): Promise<void> {
  if (stopped) {
    return;
  }
  const workspaces = Array.from(desiredWorkspaces.values()).filter(
    (workspace) => isCodeGraphAvailableForWorkspace(workspace.workspaceId),
  );
  recordRealisticStartupPerformanceEvent(
    'startup:code-graph-base:cycle-started',
    {
      workspaceCount: workspaces.length,
      repositoryCount: workspaces.reduce(
        (total, workspace) => total + workspace.repositories.length,
        0,
      ),
    },
  );
  for (const workspace of workspaces) {
    if (stopped) {
      return;
    }
    if (!isCodeGraphAvailableForWorkspace(workspace.workspaceId)) {
      continue;
    }
    await runCodeGraphBaseMaintenance({
      workspaceId: workspace.workspaceId,
      repositoryCount: workspace.repositories.length,
      available: () => isCodeGraphAvailableForWorkspace(workspace.workspaceId),
      stopped: () => stopped,
    });
  }
  recordRealisticStartupPerformanceEvent(
    'startup:code-graph-base:cycle-completed',
  );
}

function scheduleMaintenanceCycle(options?: { immediate?: boolean }): void {
  dirty = true;
  if (!started || stopped || cyclePromise !== null) {
    return;
  }
  if (cycleTimer !== null) {
    if (!options?.immediate) {
      return;
    }
    clearTimeout(cycleTimer);
    cycleTimer = null;
  }
  if (periodicTimer !== null) {
    clearTimeout(periodicTimer);
    periodicTimer = null;
  }
  cycleTimer = setTimeout(
    () => {
      cycleTimer = null;
      dirty = false;
      const cycleStartedAt = performance.now();
      cyclePromise = runMaintenanceCycle().finally(() => {
        cyclePromise = null;
        if (dirty) {
          scheduleMaintenanceCycle();
        } else if (!stopped && desiredWorkspaces.size > 0) {
          periodicTimer = setTimeout(
            () => {
              periodicTimer = null;
              scheduleMaintenanceCycle();
            },
            nextMaintenanceDelayMs(performance.now() - cycleStartedAt),
          );
          periodicTimer.unref?.();
        }
      });
    },
    options?.immediate ? 0 : MAINTENANCE_START_DELAY_MS,
  );
  cycleTimer.unref?.();
}

function workspaceDescriptor(item: SidebarItem): DesiredBaseWorkspace | null {
  if (item.type === 'cowork') {
    return null;
  }
  if (item.type === 'single-repo') {
    return {
      workspaceId: item.id,
      repositories: [
        { repoId: WORKSPACE_ROOT_REPO_ID, repoPath: item.repoPath },
      ],
    };
  }
  return {
    workspaceId: item.id,
    repositories: [
      ...(item.sourceRepoPath
        ? [
            {
              repoId: WORKSPACE_ROOT_REPO_ID,
              repoPath: item.sourceRepoPath,
            },
          ]
        : []),
      ...item.repos.map((repository) => ({
        repoId: repository.id,
        repoPath: repository.repoPath,
      })),
    ],
  };
}

function desiredWorkspacesSignature(): string {
  return JSON.stringify(
    Array.from(desiredWorkspaces.values())
      .map((workspace) => [
        workspace.workspaceId,
        workspace.repositories.map((repository) => [
          repository.repoId,
          repository.repoPath,
        ]),
      ])
      .sort(([left], [right]) => String(left).localeCompare(String(right))),
  );
}

export function syncCodeGraphBaseRepositories(
  items: SidebarItem[],
  preserveWorkspaceIds: ReadonlySet<string> = new Set(),
): void {
  const previousSignature = desiredWorkspacesSignature();
  const nextDesiredWorkspaces = new Map<string, DesiredBaseWorkspace>();
  for (const item of items) {
    const descriptor = workspaceDescriptor(item);
    if (descriptor !== null) {
      nextDesiredWorkspaces.set(descriptor.workspaceId, descriptor);
    }
  }
  for (const workspaceId of Array.from(preserveWorkspaceIds)) {
    const existing = desiredWorkspaces.get(workspaceId);
    if (existing !== undefined && !nextDesiredWorkspaces.has(workspaceId)) {
      nextDesiredWorkspaces.set(workspaceId, existing);
    }
  }
  desiredWorkspaces.clear();
  for (const [workspaceId, descriptor] of Array.from(
    nextDesiredWorkspaces.entries(),
  )) {
    desiredWorkspaces.set(workspaceId, descriptor);
  }
  recordRealisticStartupPerformanceEvent(
    'startup:code-graph-base:repositories-synced',
    {
      workspaceCount: desiredWorkspaces.size,
      repositoryCount: Array.from(desiredWorkspaces.values()).reduce(
        (total, workspace) => total + workspace.repositories.length,
        0,
      ),
    },
  );
  if (desiredWorkspacesSignature() !== previousSignature) {
    scheduleMaintenanceCycle();
  }
}

export function reconcileCodeGraphBaseMaintenance(): Promise<void> {
  if (!stopped) scheduleMaintenanceCycle({ immediate: true });
  return Promise.resolve();
}

export function startCodeGraphBaseMaintenance(): void {
  if (started) {
    return;
  }
  started = true;
  stopped = false;
  recordRealisticStartupPerformanceEvent(
    'startup:code-graph-base:manager-started',
  );
  scheduleMaintenanceCycle();
}

export async function shutdownCodeGraphBaseMaintenance(): Promise<void> {
  stopped = true;
  dirty = false;
  if (cycleTimer !== null) {
    clearTimeout(cycleTimer);
    cycleTimer = null;
  }
  if (periodicTimer !== null) {
    clearTimeout(periodicTimer);
    periodicTimer = null;
  }
  cancelCodeGraphBaseMaintenance('The app is shutting down.');
  await cyclePromise?.catch(() => undefined);
  desiredWorkspaces.clear();
  started = false;
}

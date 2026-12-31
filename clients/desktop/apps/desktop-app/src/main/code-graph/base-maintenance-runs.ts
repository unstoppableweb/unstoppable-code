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

/*
 * The code-graph base manager's maintenance as core initiated work
 * (CAN-5619). Each maintenance cycle maintains one workspace at a time: the
 * workspace's maintenance is one `core.initiatedWork.run` with a `system`
 * origin, and the run dispatches `worker.codeGraph.build` for the
 * workspace's bases in maintenance mode. The worker rebuilds a base only when
 * its shadow moved, one repository at a time, in the `maintenance` class, so
 * queue policy is unchanged. core-daemon builds the bases (CAN-9905); the
 * cycle's cadence, over the sidebar's workspaces, is below.
 */

interface DesiredBaseWorkspace {
  workspaceId: string;
  customLanguageRepoPath: string | null;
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

let runtimeForTests: BaseMaintenanceRuntime | null = null;

/** Test seam: run base maintenance over a runtime built from real parts. */
export function setBaseMaintenanceRuntimeForTests(
  runtime: BaseMaintenanceRuntime | null,
): void {
  runtimeForTests = runtime;
}

function activeRuntime(): BaseMaintenanceRuntime | null {
  return runtimeForTests ?? getActiveDesktopRuntimeIfAccepting();
}

export interface BaseMaintenanceRun {
  workspaceId: string;
  repositoryCount: number;
  /** The code graph is still on for the workspace. */
  available(): boolean;
  /** The base manager is shutting down. */
  stopped(): boolean;
}

/**
 * How a workspace's maintenance ended. `not-started`: no runtime accepts
 * work (the app is quitting), so nothing was recorded.
 */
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

/**
 * The run's status from the workspace's base outcomes: succeeded when every
 * base is current, timed out or stopped when that is what kept a base from
 * being current, failed otherwise.
 */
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
        // One maintenance per run: a retry of the run's dispatch joins it.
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

/**
 * Maintains one workspace's bases as initiated work and resolves once the
 * run ends. Never rejects: a failed maintenance waits for the next cycle.
 */
export async function runCodeGraphBaseMaintenance(
  run: BaseMaintenanceRun,
): Promise<BaseMaintenanceOutcome> {
  const runtime = activeRuntime();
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
      // Local graph maintenance: the desktop authority is accountable.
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

/** Cancels every live base-maintenance run, recording why on each. */
export function cancelCodeGraphBaseMaintenance(reason: string): void {
  const runtime = activeRuntime();
  if (runtime === null) return;
  void runtime.initiatedWork
    .cancelWhere(isBaseMaintenanceRun, {
      requestedBy: BASE_MAINTENANCE_CALLER.principalId,
      reason,
    })
    .catch(() => undefined);
}

// --- The maintenance cadence ------------------------------------------------

const desiredWorkspaces = new Map<string, DesiredBaseWorkspace>();
let started = false;
let stopped = false;
let dirty = false;
let cyclePromise: Promise<void> | null = null;
let cycleTimer: NodeJS.Timeout | null = null;
let periodicTimer: NodeJS.Timeout | null = null;
const MAINTENANCE_INTERVAL_MS = 15 * 60 * 1000;
// Base maintenance is opportunistic background work. Give latency-sensitive
// startup, project hydration, and worktree creation a chance to settle before
// cloning shadows or starting parser workers for the first time.
const MAINTENANCE_START_DELAY_MS = 10_000;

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
  // Each workspace's maintenance is one initiated-work run that dispatches
  // worker.codeGraph.build in maintenance mode (CAN-5619); the run lands in
  // core-daemon's base builds (CAN-9905). Workspaces run one at a time.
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
      cyclePromise = runMaintenanceCycle().finally(() => {
        cyclePromise = null;
        if (dirty) {
          scheduleMaintenanceCycle();
        } else if (!stopped && desiredWorkspaces.size > 0) {
          periodicTimer = setTimeout(() => {
            periodicTimer = null;
            scheduleMaintenanceCycle();
          }, MAINTENANCE_INTERVAL_MS);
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
      customLanguageRepoPath: item.repoPath,
      repositories: [
        { repoId: WORKSPACE_ROOT_REPO_ID, repoPath: item.repoPath },
      ],
    };
  }
  return {
    workspaceId: item.id,
    customLanguageRepoPath: item.sourceRepoPath ?? null,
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

/** Order-independent identity of the desired base set. */
function desiredWorkspacesSignature(): string {
  return JSON.stringify(
    Array.from(desiredWorkspaces.values())
      .map((workspace) => [
        workspace.workspaceId,
        workspace.customLanguageRepoPath,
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
  // Projects reload on many unrelated events. Re-arming here on every reload
  // replaced the 15-minute cadence with a cycle 10 seconds after each one, so
  // only an actual change to the desired repositories reschedules.
  if (desiredWorkspacesSignature() !== previousSignature) {
    scheduleMaintenanceCycle();
  }
}

/**
 * Availability changed: a cycle now. core-daemon stops the base builds of a
 * project turned off on its own preference poll.
 */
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

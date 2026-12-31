import { AsyncLocalStorage } from 'node:async_hooks';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  WORKER_SCRIPT_GRANTS,
  type CanopyCallerDescriptor,
  type WorkerScriptExecuteParams,
} from '@canopy/protocol/canopy-core';
import { isDaemonRoutableWindowCaller } from '../canopy-runtime/daemon-routable-caller';

/**
 * A one-operation route the `script:run` handler and main's lifecycle runs
 * open; the dispatcher's worker.script.execute handler claims it (CAN-5087,
 * CAN-4737). Every other script caller keeps Electron main's worker. Work the
 * run schedules later inherits the async context, never the route.
 */
export interface DaemonScriptRoute {
  /** Takes the route for this run; false once one has taken it. */
  claim(): boolean;
  /** The run the route took went to the daemon, not in process. */
  servedByDaemon(): void;
}

const routes = new AsyncLocalStorage<DaemonScriptRoute>();

/** Runs `work` with the daemon route open when `selected`. */
export async function withDaemonScriptRoute<T>(
  selected: boolean,
  work: () => Promise<T>,
): Promise<{ value: T; daemon: boolean }> {
  if (!selected) return { value: await work(), daemon: false };
  let claimed = false;
  let daemon = false;
  const value = await routes.run(
    {
      claim: () => {
        if (claimed) return false;
        claimed = true;
        return true;
      },
      servedByDaemon: () => {
        daemon = true;
      },
    },
    work,
  );
  return { value, daemon };
}

/** The route this dispatch may take, if its IPC handler opened one. */
export function currentDaemonScriptRoute(): DaemonScriptRoute | undefined {
  return routes.getStore();
}

/**
 * D2's per-run conditions, as code: recorded, not terminal-backed, a worktree
 * context with ids. Either priority: lifecycle runs go at background priority
 * (CAN-4737), which the daemon's process host applies.
 */
export function isDaemonScriptRunEligible(
  params: WorkerScriptExecuteParams,
): boolean {
  return (
    params.record !== undefined &&
    params.terminal === undefined &&
    (params.context.kind === 'project' ||
      params.context.kind === 'workspace-root' ||
      params.context.kind === 'workspace-repo') &&
    params.scope.workspaceId !== undefined &&
    params.scope.worktreeId !== undefined
  );
}

// Not the run route's gate. The daemon's fence refuses an unidentified Stop
// (refusesUnidentifiedStop, CAN-7520); a Windows record is identified by its
// PID and creation time, proven on the handle the daemon would end (CAN-9905).
export const DAEMON_SCRIPT_STOP_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export function isDaemonScriptStopPlatform(
  platform: PlatformOperatingSystem | null,
): boolean {
  return platform !== null && DAEMON_SCRIPT_STOP_PLATFORMS[platform] === true;
}

/**
 * The caller a run-history read acts as (CAN-9913): a window of main's own
 * renderer as itself, with the script read grant only, so the daemon route
 * applies and an outage fails it closed; the Remote Control bridge, the only
 * other sender the resolver admits, as main's core caller, as before (no
 * caller). An untrusted sender's resolver failure is the answer.
 */
export function scriptRunHistoryCaller(
  caller: CanopyCallerDescriptor,
): CanopyCallerDescriptor | undefined {
  return isDaemonRoutableWindowCaller(caller)
    ? { ...caller, grants: [WORKER_SCRIPT_GRANTS.read] }
    : undefined;
}

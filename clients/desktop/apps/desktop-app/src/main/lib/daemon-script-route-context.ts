import { AsyncLocalStorage } from 'node:async_hooks';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  WORKER_SCRIPT_GRANTS,
  type CanopyCallerDescriptor,
  type WorkerScriptExecuteParams,
} from '@canopy/protocol/canopy-core';
import { isDaemonRoutableWindowCaller } from '../canopy-runtime/daemon-routable-caller';

export interface DaemonScriptRoute {
  claim(): boolean;
  servedByDaemon(): void;
}

const routes = new AsyncLocalStorage<DaemonScriptRoute>();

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

export function currentDaemonScriptRoute(): DaemonScriptRoute | undefined {
  return routes.getStore();
}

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

export function scriptRunHistoryCaller(
  caller: CanopyCallerDescriptor,
): CanopyCallerDescriptor | undefined {
  return isDaemonRoutableWindowCaller(caller)
    ? { ...caller, grants: [WORKER_SCRIPT_GRANTS.read] }
    : undefined;
}

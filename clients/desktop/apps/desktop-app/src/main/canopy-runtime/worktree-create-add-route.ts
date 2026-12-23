import type {
  CanopyCallerDescriptor,
  WorkerGitWorktreeAddParams,
  WorkerGitWorktreeAddResult,
} from '@canopy/protocol/canopy-core';

type WorktreeCreateAddRoute = (
  caller: CanopyCallerDescriptor,
  params: WorkerGitWorktreeAddParams,
  direct: () => Promise<WorkerGitWorktreeAddResult>,
) => Promise<WorkerGitWorktreeAddResult>;

let installed: WorktreeCreateAddRoute | undefined;

/** Composition installs the daemon route for worktree create's add (CAN-9221). */
export function installWorktreeCreateAddRoute(
  route: WorktreeCreateAddRoute,
): () => void {
  installed = route;
  return (): void => {
    if (installed === route) installed = undefined;
  };
}

/** Worktree create's add: the installed route, or in process without one. */
export function routeWorktreeCreateAdd(
  caller: CanopyCallerDescriptor,
  params: WorkerGitWorktreeAddParams,
  direct: () => Promise<WorkerGitWorktreeAddResult>,
): Promise<WorkerGitWorktreeAddResult> {
  return installed ? installed(caller, params, direct) : direct();
}

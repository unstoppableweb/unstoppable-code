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

export function installWorktreeCreateAddRoute(
  route: WorktreeCreateAddRoute,
): () => void {
  installed = route;
  return (): void => {
    if (installed === route) installed = undefined;
  };
}

export function routeWorktreeCreateAdd(
  caller: CanopyCallerDescriptor,
  params: WorkerGitWorktreeAddParams,
  direct: () => Promise<WorkerGitWorktreeAddResult>,
): Promise<WorkerGitWorktreeAddResult> {
  return installed ? installed(caller, params, direct) : direct();
}

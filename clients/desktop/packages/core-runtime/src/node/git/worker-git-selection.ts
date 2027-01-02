import { CanopyOperationError } from '../../runtime/errors';

export interface WorkerGitServedSelection {
  readonly authorityId: string;
  readonly targetId?: string;
}

export function assertWorkerGitServedSelection(
  scope: { readonly authorityId?: string; readonly targetId?: string },
  host: WorkerGitServedSelection,
): void {
  if (
    (scope.authorityId !== undefined &&
      scope.authorityId !== host.authorityId) ||
    (scope.targetId !== undefined && scope.targetId !== host.targetId)
  )
    throw new CanopyOperationError({
      kind: 'capability_unavailable',
      message: 'The selected Git authority or target is unavailable.',
      retry: { kind: 'never' },
    });
}

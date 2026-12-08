import { AsyncLocalStorage } from 'node:async_hooks';

interface WorkflowSettingsCommand {
  readonly commandId: string;
  readonly projectId: string;
  readonly worktreeId: string;
}

interface WorkflowSettingsSelection extends WorkflowSettingsCommand {
  readonly isCurrent?: () => boolean;
  readonly isRouteCurrent?: () => Promise<boolean>;
  readonly signal?: AbortSignal;
}

const selection = new AsyncLocalStorage<WorkflowSettingsSelection>();

export class WorkflowSettingsPublicationConflictError extends Error {
  override readonly name = 'WorkflowSettingsPublicationConflictError';
  constructor(message = 'The open workflow assistant changed.') {
    super(message);
  }
}

function assertNotCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted)
    throw new WorkflowSettingsPublicationConflictError(
      'The settings action was cancelled.',
    );
}

/** Carries an in-process guard for one command through core.chat.update. */
export function withWorkflowSettingsSelection<T>(
  request: WorkflowSettingsSelection,
  run: () => Promise<T>,
): Promise<T> {
  return selection.run(request, run);
}

export function workflowSettingsPublishGuard(
  command: WorkflowSettingsCommand,
  existing: { beforePublish?: () => void },
): { preparePublish?: () => Promise<void>; beforePublish?: () => void } {
  const guard = selection.getStore();
  if (
    guard?.commandId !== command.commandId ||
    guard.projectId !== command.projectId ||
    guard.worktreeId !== command.worktreeId
  )
    return existing;
  return {
    ...(guard.isRouteCurrent
      ? {
          preparePublish: async (): Promise<void> => {
            assertNotCancelled(guard.signal);
            const routeCurrent = await guard.isRouteCurrent?.();
            assertNotCancelled(guard.signal);
            if (routeCurrent === false)
              throw new WorkflowSettingsPublicationConflictError();
          },
        }
      : {}),
    beforePublish: (): void => {
      existing.beforePublish?.();
      assertNotCancelled(guard.signal);
      if (guard.isCurrent?.() === false)
        throw new WorkflowSettingsPublicationConflictError();
    },
  };
}

interface TaskScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

interface ReopenedWatch {
  readonly reopened: () => boolean;
  readonly stop: () => void;
}

const watches = new Set<(scope: TaskScope, chatId: string) => void>();

export function noteChatReopened(scope: TaskScope, chatId: string): void {
  for (const tell of watches) tell(scope, chatId);
}

export function watchReopenedChats(
  { projectId, worktreeId }: TaskScope,
  chatIds: readonly string[],
): ReopenedWatch {
  let seen = false;
  const tell = (scope: TaskScope, chatId: string): void => {
    seen ||=
      scope.projectId === projectId &&
      scope.worktreeId === worktreeId &&
      chatIds.includes(chatId);
  };
  watches.add(tell);
  return {
    reopened: () => seen,
    stop: () => {
      watches.delete(tell);
    },
  };
}

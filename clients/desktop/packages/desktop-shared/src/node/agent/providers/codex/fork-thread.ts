interface CodexForkTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

const pendingForks = new Map<
  string,
  { sourceThreadId: string; result: Promise<string> }
>();

function forkTargetKey(target: CodexForkTarget): string {
  return JSON.stringify([target.projectId, target.worktreeId, target.chatId]);
}

export async function trackPendingCodexFork(
  target: CodexForkTarget & { sourceThreadId: string },
  fork: () => Promise<string>,
): Promise<string> {
  const key = forkTargetKey(target);
  const existing = pendingForks.get(key);
  if (existing) {
    if (existing.sourceThreadId !== target.sourceThreadId)
      throw new Error(
        'A different source thread is already being forked into this chat',
      );
    return existing.result;
  }
  const result = fork();
  pendingForks.set(key, { sourceThreadId: target.sourceThreadId, result });
  try {
    return await result;
  } finally {
    if (pendingForks.get(key)?.result === result) pendingForks.delete(key);
  }
}

export async function waitForPendingCodexFork(
  target: CodexForkTarget,
  signal: AbortSignal,
): Promise<string | undefined> {
  signal.throwIfAborted();
  const pending = pendingForks.get(forkTargetKey(target));
  if (!pending) return undefined;
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      reject(new Error('Fork continuation cancelled'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    void pending.result.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', onAbort);
    });
  });
}

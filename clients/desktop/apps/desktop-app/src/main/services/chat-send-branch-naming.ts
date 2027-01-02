interface ChatSendBranchNamingTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly userMessageId: string;
}

const marks = new Map<string, number>();

function markKey(target: ChatSendBranchNamingTarget): string {
  return [
    target.projectId,
    target.worktreeId,
    target.chatId,
    target.userMessageId,
  ].join('\u0000');
}

export async function withoutBranchNaming<T>(
  target: ChatSendBranchNamingTarget,
  send: () => Promise<T>,
): Promise<T> {
  const key = markKey(target);
  marks.set(key, (marks.get(key) ?? 0) + 1);
  try {
    return await send();
  } finally {
    const left = (marks.get(key) ?? 1) - 1;
    if (left > 0) marks.set(key, left);
    else marks.delete(key);
  }
}

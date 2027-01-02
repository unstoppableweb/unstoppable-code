export function buildChatSessionKey(
  projectId: string,
  worktreeId: string,
  chatId: string,
): string {
  return `${projectId}/${worktreeId}/${chatId}`;
}

export function parseChatSessionKey(key: string): {
  projectId: string;
  worktreeId: string;
  chatId: string;
} {
  const parts = key.split('/');
  if (parts.length !== 3) {
    throw new Error(`Invalid session key: ${key}`);
  }

  const [projectId, worktreeId, chatId] = parts;
  if (!projectId || !worktreeId || !chatId) {
    throw new Error(`Invalid session key: ${key}`);
  }
  return { projectId, worktreeId, chatId };
}

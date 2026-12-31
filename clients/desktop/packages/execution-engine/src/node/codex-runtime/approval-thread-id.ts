export function extractApprovalThreadId(
  params: Record<string, unknown> | null,
): string | undefined {
  if (!params) {
    return undefined;
  }
  const threadId = params.threadId;
  if (typeof threadId === 'string') {
    return threadId;
  }
  const conversationId = params.conversationId;
  return typeof conversationId === 'string' ? conversationId : undefined;
}

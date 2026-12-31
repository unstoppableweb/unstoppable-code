import { CodexAppServerJsonRpcError } from './connection';

export function isCodexThreadGone(error: unknown, threadId: string): boolean {
  return (
    error instanceof CodexAppServerJsonRpcError &&
    [
      `thread not found: ${threadId}`,
      `thread not loaded: ${threadId}`,
      `no rollout found for thread id ${threadId}`,
    ].includes(error.message.trim())
  );
}

export function isCodexThreadMissing(
  error: unknown,
  threadId: string,
): boolean {
  return (
    error instanceof CodexAppServerJsonRpcError &&
    error.method === 'thread/resume' &&
    error.message.trim() === `no rollout found for thread id ${threadId}`
  );
}

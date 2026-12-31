import { AcpClientError } from '../acp/errors';
import type { AcpClient } from '../acp/types';

export class AntigravityResumeFailure extends Error {
  constructor(
    readonly sessionId: string,
    readonly resumeError: AcpClientError,
  ) {
    super(resumeError.message);
    this.name = 'AntigravityResumeFailure';
  }
}

export function antigravityResumeFailure(
  error: unknown,
  sessionId: string,
): AntigravityResumeFailure | undefined {
  return error instanceof AcpClientError &&
    error.code === 'provider' &&
    error.method === 'session/resume' &&
    error.rpcCode === -32603
    ? new AntigravityResumeFailure(sessionId, error)
    : undefined;
}

export async function isAntigravitySessionMissing(
  client: AcpClient,
  error: unknown,
  sessionId: string,
  signal: AbortSignal,
): Promise<boolean> {
  signal.throwIfAborted();
  if (
    !(error instanceof AcpClientError) ||
    error.code !== 'provider' ||
    error.method !== 'session/resume' ||
    error.rpcCode !== -32603 ||
    error.providerDetails !==
      `Failed to read session ${sessionId}; retry, or load it with session/load`
  )
    return false;

  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 10; page += 1) {
    const result = await client.listSessions(cursor ? { cursor } : {}, signal);
    signal.throwIfAborted();
    if (result.sessions.some((entry) => entry.sessionId === sessionId))
      return false;
    if (!result.nextCursor) return true;
    if (cursors.has(result.nextCursor)) return false;
    cursors.add(result.nextCursor);
    cursor = result.nextCursor;
  }
  return false;
}

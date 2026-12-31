export interface AntigravityVerification {
  url?: string;
}

export function readAntigravityVerification(
  value: unknown,
): AntigravityVerification | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return undefined;
  if (!('url' in value) || typeof value.url !== 'string') return {};
  const raw = value.url;
  const challenge = 'https://accounts.google.com/v3/signin/continue';
  if (
    raw.length > 8192 ||
    (raw !== challenge && !raw.startsWith(challenge + '?'))
  )
    return {};
  return { url: raw };
}

export interface SessionResumeFailure {
  kind: 'resume-failed';
  provider: 'antigravity';
  sessionId: string;
}

export function readSessionResumeFailure(
  value: unknown,
): SessionResumeFailure | undefined {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('kind' in value) ||
    value.kind !== 'resume-failed' ||
    !('provider' in value) ||
    value.provider !== 'antigravity' ||
    !('sessionId' in value) ||
    typeof value.sessionId !== 'string' ||
    value.sessionId.length === 0 ||
    value.sessionId.length > 1024
  )
    return undefined;
  return {
    kind: value.kind,
    provider: value.provider,
    sessionId: value.sessionId,
  };
}

export function resumeFailureUserIndex<T extends { role: string }>(
  messages: readonly T[],
  failuresFor: (message: T) => readonly unknown[],
): number | undefined {
  let failed = false;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message) continue;
    if (message.role === 'user') return failed ? index : undefined;
    if (
      failuresFor(message).some((failure) => readSessionResumeFailure(failure))
    )
      failed = true;
    else if (message.role === 'assistant' && !failed) return undefined;
  }
  return undefined;
}

interface ChatScope {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

interface WaitingSecretRequest {
  readonly wait: AbortController;
  requestId?: string;
  stopping: boolean;
  stopRequested: boolean;
  declined?: { readonly answeredFrom?: 'browser' | 'mobile' };
}

const waitingRequests = new Map<string, Set<WaitingSecretRequest>>();
const settling = new Map<string, 'submit' | 'decline'>();

function chatKey(scope: ChatScope): string {
  return JSON.stringify([scope.projectId, scope.worktreeId, scope.chatId]);
}

export function registerWaitingSecretRequest(
  scope: ChatScope,
  wait: AbortController,
): {
  identify: (requestId: string) => void;
  declined: () => { readonly answeredFrom?: 'browser' | 'mobile' } | undefined;
  dispose: () => void;
} {
  const key = chatKey(scope);
  const entry: WaitingSecretRequest = {
    wait,
    stopping: false,
    stopRequested: false,
  };
  const entries = waitingRequests.get(key) ?? new Set<WaitingSecretRequest>();
  entries.add(entry);
  waitingRequests.set(key, entries);
  return {
    identify: (requestId): void => {
      entry.requestId = requestId;
    },
    declined: () => entry.declined,
    dispose: (): void => {
      const current = waitingRequests.get(key);
      current?.delete(entry);
      if (current?.size === 0) waitingRequests.delete(key);
    },
  };
}

export function beginSettlingSecretRequest(
  requestId: string,
  kind: 'submit' | 'decline',
): 'started' | 'busy' | 'declining' | 'stopping' {
  const current = settling.get(requestId);
  if (current !== undefined)
    return current === 'decline' ? 'declining' : 'busy';
  for (const entries of waitingRequests.values())
    for (const entry of entries)
      if (entry.requestId === requestId && entry.stopping) return 'stopping';
  settling.set(requestId, kind);
  return 'started';
}

export function endSettlingSecretRequest(requestId: string): void {
  settling.delete(requestId);
  for (const entries of waitingRequests.values())
    for (const entry of entries)
      if (entry.requestId === requestId && entry.stopRequested)
        entry.wait.abort();
}

export function declineWaitingSecretRequest(
  requestId: string,
  answeredFrom?: 'browser' | 'mobile',
): boolean {
  for (const entries of waitingRequests.values())
    for (const entry of entries) {
      if (entry.requestId !== requestId) continue;
      if (entry.stopping || entry.wait.signal.aborted) return false;
      entry.declined = answeredFrom === undefined ? {} : { answeredFrom };
      entry.wait.abort();
      return true;
    }
  return false;
}

export function captureWaitingSecretRequests(scope: ChatScope): () => number {
  const captured = [...(waitingRequests.get(chatKey(scope)) ?? [])];
  for (const entry of captured) entry.stopping = true;
  return (): number => {
    let cancelled = 0;
    for (const entry of captured) {
      if (entry.wait.signal.aborted) continue;
      if (entry.requestId !== undefined && settling.has(entry.requestId)) {
        entry.stopRequested = true;
        continue;
      }
      entry.wait.abort();
      cancelled += 1;
    }
    return cancelled;
  };
}

export function cancelWaitingSecretRequests(scope: ChatScope): number {
  return captureWaitingSecretRequests(scope)();
}

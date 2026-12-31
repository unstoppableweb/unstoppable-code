let pending = 0;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of Array.from(listeners)) listener();
}

export function isResumePending(): boolean {
  return pending > 0;
}

export function subscribeResumePending(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export function beginResume(): () => void {
  pending += 1;
  notify();
  let ended = false;
  return (): void => {
    if (ended) return;
    ended = true;
    pending -= 1;
    notify();
  };
}

export function trackResume(work: () => void | Promise<unknown>): void {
  const end = beginResume();
  try {
    void Promise.resolve(work()).then(end, end);
  } catch {
    end();
  }
}

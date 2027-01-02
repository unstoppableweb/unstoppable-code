import type { PrStatusData } from '../../types/github';

export interface PullRequestFingerprint {
  status: string;
  remarks: string;
}

export interface PullRequestSweptEvent {
  owner: string;
  repo: string;
  number: number;
  fingerprint: PullRequestFingerprint;
  status?: PrStatusData;
}

const sweptListeners = new Set<(event: PullRequestSweptEvent) => void>();

export function onPullRequestSwept(
  listener: (event: PullRequestSweptEvent) => void,
): () => void {
  sweptListeners.add(listener);
  return () => {
    sweptListeners.delete(listener);
  };
}

export function emitPullRequestSwept(event: PullRequestSweptEvent): void {
  for (const listener of Array.from(sweptListeners)) {
    try {
      listener(event);
    } catch {}
  }
}

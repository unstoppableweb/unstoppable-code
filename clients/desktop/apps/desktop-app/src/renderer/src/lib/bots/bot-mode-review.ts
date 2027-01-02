import { useSyncExternalStore } from 'react';

export interface BotModeReviewRequest {
  readonly botId: string;
  readonly workflowName?: string;
}

let current: BotModeReviewRequest | null = null;
const listeners = new Set<() => void>();

function publish(next: BotModeReviewRequest | null): void {
  current = next;
  for (const listener of Array.from(listeners)) listener();
}

export function requestBotModeReview(request: BotModeReviewRequest): void {
  publish(request);
}

export function closeBotModeReview(): void {
  publish(null);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export function useBotModeReviewRequest(): BotModeReviewRequest | null {
  return useSyncExternalStore(subscribe, () => current);
}

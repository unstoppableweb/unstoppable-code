/**
 * CAN-10162 R5: "Review Bot mode" from anywhere a workflow's run or
 * schedule names the Bot whose mode stops it (a toast, a run, a schedule's
 * preflight, a Bot's Schedules tab). It opens that Bot's own Bot mode
 * dialog, the one its chat header opens, over the current page: the person
 * chooses there, and nothing changes the mode for them.
 */
import { useSyncExternalStore } from 'react';

export interface BotModeReviewRequest {
  readonly botId: string;
  /** The workflow that sent the person here, named in the dialog. */
  readonly workflowName?: string;
}

let current: BotModeReviewRequest | null = null;
const listeners = new Set<() => void>();

function publish(next: BotModeReviewRequest | null): void {
  current = next;
  for (const listener of Array.from(listeners)) listener();
}

/** Opens `botId`'s Bot mode dialog; a newer request replaces an open one. */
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

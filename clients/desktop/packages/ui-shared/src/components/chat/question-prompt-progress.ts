import { useCallback, useSyncExternalStore } from 'react';

export interface QuestionPromptProgress {
  readonly step: number;
  readonly selections: ReadonlyMap<number, string[]>;
  readonly texts: ReadonlyMap<number, string>;
}

const MAX_ENTRIES = 32;

const progressByRequest = new Map<string, QuestionPromptProgress>();

export function readQuestionPromptProgress(
  requestId: string,
): QuestionPromptProgress | undefined {
  return progressByRequest.get(requestId);
}

export function saveQuestionPromptProgress(
  requestId: string,
  progress: QuestionPromptProgress,
): void {
  progressByRequest.delete(requestId);
  progressByRequest.set(requestId, progress);
  while (progressByRequest.size > MAX_ENTRIES) {
    const oldest = progressByRequest.keys().next();
    if (oldest.done) break;
    progressByRequest.delete(oldest.value);
  }
}

export function clearQuestionPromptProgress(requestId: string): void {
  progressByRequest.delete(requestId);
  if (closedRequests.delete(requestId)) notifyClosedListeners();
}

const closedRequests = new Set<string>();
const closedListeners = new Set<() => void>();

function notifyClosedListeners(): void {
  closedListeners.forEach((listener) => listener());
}

function subscribeClosed(listener: () => void): () => void {
  closedListeners.add(listener);
  return (): void => {
    closedListeners.delete(listener);
  };
}

export function useQuestionPromptClosed(
  requestId: string | undefined,
): boolean {
  const read = useCallback(
    (): boolean => requestId !== undefined && closedRequests.has(requestId),
    [requestId],
  );
  return useSyncExternalStore(subscribeClosed, read, read);
}

export function setQuestionPromptClosed(
  requestId: string,
  closed: boolean,
): void {
  closedRequests.delete(requestId);
  if (closed) {
    closedRequests.add(requestId);
    while (closedRequests.size > MAX_ENTRIES) {
      const oldest = closedRequests.values().next();
      if (oldest.done) break;
      closedRequests.delete(oldest.value);
    }
  }
  notifyClosedListeners();
}

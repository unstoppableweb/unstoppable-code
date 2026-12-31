'use client';

import { useSyncExternalStore } from 'react';

export interface DecisionFocusRequest {
  readonly decisionId: string | null;
  readonly botId: string | null;
  readonly sequence: number;
}

const listeners = new Set<() => void>();
let current: DecisionFocusRequest | null = null;
let sequence = 0;

const FOCUS_REQUEST_MS = 15_000;

export function requestDecisionFocus(target: {
  readonly decisionId?: string | null;
  readonly botId?: string | null;
}): void {
  sequence += 1;
  const request: DecisionFocusRequest = {
    decisionId: target.decisionId ?? null,
    botId: target.botId ?? null,
    sequence,
  };
  current = request;
  for (const listener of listeners) listener();
  setTimeout(() => settleDecisionFocus(request), FOCUS_REQUEST_MS);
}

export function settleDecisionFocus(request: DecisionFocusRequest): void {
  if (current?.sequence !== request.sequence) return;
  current = null;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

const read = (): DecisionFocusRequest | null => current;

export function useDecisionFocusRequest(): DecisionFocusRequest | null {
  return useSyncExternalStore(subscribe, read, read);
}

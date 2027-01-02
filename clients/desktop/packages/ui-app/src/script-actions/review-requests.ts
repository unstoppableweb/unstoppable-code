'use client';

import { useEffect, useRef } from 'react';

export type ScriptActionsReviewSource =
  | 'composer'
  | 'toast'
  | 'settings'
  | 'app-advisor';

export interface ScriptActionsReviewOpenRequest {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly source: ScriptActionsReviewSource;
}

type Listener = (request: ScriptActionsReviewOpenRequest) => void;

const listeners = new Set<Listener>();

export function requestScriptActionsReview(
  request: ScriptActionsReviewOpenRequest,
): boolean {
  if (listeners.size === 0) return false;
  for (const listener of [...listeners]) listener(request);
  return true;
}

export function useScriptActionsReviewRequests(
  handler: (request: ScriptActionsReviewOpenRequest) => void,
): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  useEffect(() => {
    const listener: Listener = (request) => handlerRef.current(request);
    listeners.add(listener);
    return (): void => {
      listeners.delete(listener);
    };
  }, []);
}

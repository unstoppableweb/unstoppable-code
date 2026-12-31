'use client';

import { useSyncExternalStore } from 'react';

let openKind: string | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

function getSnapshot(): string | null {
  return openKind;
}

function getServerSnapshot(): null {
  return null;
}

export function setComposerWorkDrawerOpenKind(kind: string | null): void {
  if (openKind === kind) return;
  openKind = kind;
  for (const listener of listeners) listener();
}

export function useComposerWorkDrawerOpenKind(): string | null {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

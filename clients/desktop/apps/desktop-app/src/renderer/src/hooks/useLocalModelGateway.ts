import { useSyncExternalStore } from 'react';
import type { LocalModelGatewayState } from '@canopy/desktop-shared/types';

let snapshot: LocalModelGatewayState | null | undefined;
let readSequence = 0;
const listeners = new Set<() => void>();
let stopChanges: (() => void) | null = null;

function publish(next: LocalModelGatewayState | null): void {
  if (
    snapshot !== undefined &&
    JSON.stringify(snapshot) === JSON.stringify(next)
  ) {
    return;
  }
  snapshot = next;
  listeners.forEach((listener) => listener());
}

function read(): void {
  const sequence = ++readSequence;
  void window.api.localModelGateway.read().then(
    (state) => {
      if (sequence === readSequence) publish(state);
    },
    () => {
      if (sequence === readSequence) publish(null);
    },
  );
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (stopChanges === null) {
    stopChanges = window.api.localModelGateway.onChanged(read);
    read();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0 || stopChanges === null) return;
    stopChanges();
    stopChanges = null;
  };
}

function getSnapshot(): LocalModelGatewayState | null | undefined {
  return snapshot;
}

export function useLocalModelGateway():
  | LocalModelGatewayState
  | null
  | undefined {
  return useSyncExternalStore(subscribe, getSnapshot);
}

export function refreshLocalModelGateway(): void {
  if (stopChanges !== null) read();
}

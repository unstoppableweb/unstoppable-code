import { useSyncExternalStore } from 'react';
import type { ComposerMenuController } from './useComposerMenu';

export interface ComposerMenuChannel {
  readonly getSnapshot: () => ComposerMenuController | null;
  readonly subscribe: (listener: () => void) => () => void;
  readonly publish: (controller: ComposerMenuController | null) => void;
}

export function createComposerMenuChannel(): ComposerMenuChannel {
  let current: ComposerMenuController | null = null;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => current,
    subscribe: (listener) => {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    publish: (controller) => {
      if (controller === current) return;
      current = controller;
      for (const listener of listeners) listener();
    },
  };
}

const noChannel = (): null => null;
const noSubscription = (): (() => void) => () => undefined;

export function useComposerMenuChannel(
  channel: ComposerMenuChannel | undefined,
): ComposerMenuController | null {
  return useSyncExternalStore(
    channel?.subscribe ?? noSubscription,
    channel?.getSnapshot ?? noChannel,
    noChannel,
  );
}

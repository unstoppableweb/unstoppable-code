'use client';

import { useEffect, useState, useSyncExternalStore } from 'react';
import type { PinnedToast } from '@/components/remote-control/notifications/ToastHost';

const NO_PINS: readonly PinnedToast[] = [];
let pins: readonly PinnedToast[] = NO_PINS;
let pageHosts: readonly symbol[] = [];
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export function publishStandingConditionPins(
  next: readonly PinnedToast[],
): void {
  if (pins === next) return;
  pins = next;
  notify();
}

export function useStandingConditionPins(): readonly PinnedToast[] {
  return useSyncExternalStore(
    subscribe,
    () => pins,
    () => NO_PINS,
  );
}

export function usePageToastHost(enabled: boolean): boolean {
  const [token] = useState(() => Symbol('page-toast-host'));
  useEffect(() => {
    if (!enabled) return undefined;
    pageHosts = [...pageHosts, token];
    notify();
    return (): void => {
      pageHosts = pageHosts.filter((entry) => entry !== token);
      notify();
    };
  }, [enabled, token]);
  return useSyncExternalStore(
    subscribe,
    () => enabled && pageHosts[0] === token,
    () => false,
  );
}

export function usePageToastHostMounted(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => pageHosts.length > 0,
    () => false,
  );
}

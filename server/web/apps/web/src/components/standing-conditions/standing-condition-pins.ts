'use client';

import { useEffect, useState, useSyncExternalStore } from 'react';
import type { PinnedToast } from '@/components/remote-control/notifications/ToastHost';

/**
 * The app's standing-condition card (CAN-6361), shown in exactly one toast
 * stack: the page's own stack (the first page stack mounted) carries it, so a
 * dialog's nested stack never takes it from the page; and the app shell's
 * own stack shows it only while no page stack is mounted. Its producer owns
 * the card, including closing it, so a close holds when the carrying stack
 * changes.
 */
const NO_PINS: readonly PinnedToast[] = [];
let pins: readonly PinnedToast[] = NO_PINS;
// Mounted page stacks, oldest first; the first one carries the card.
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

/**
 * Registers a page's own toast stack while it is mounted. True while this
 * stack is the one carrying the standing-condition card.
 */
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

/** Whether a page's own toast stack is mounted to carry the card. */
export function usePageToastHostMounted(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => pageHosts.length > 0,
    () => false,
  );
}

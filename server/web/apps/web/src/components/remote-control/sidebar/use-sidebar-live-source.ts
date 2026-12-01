'use client';

import {
  useContext,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from 'react';
import { usePathname } from 'next/navigation';
import { useGuestGate } from '@/components/guest-gate';
import type { RemoteControlSessionShellState } from '@/components/remote-control/remote-control-types';
import {
  SidebarNavigateHrefContext,
  SidebarStoreContext,
  useSidebarStore,
} from './sidebar-context';
import type {
  SidebarChrome,
  SidebarChromeScope,
  SidebarValue,
  SidebarValueInput,
} from './sidebar-store';
import { sidebarChromeScopeMatches } from './sidebar-store';

/**
 * Publish `/chat`'s high-fidelity projection upward into the app-shell rail.
 * Its `releaseSeed` is handed back to the baseline when the owner unmounts.
 */
export function useSidebarLiveSource(value: SidebarValueInput): void {
  const store = useSidebarStore();
  const { isGuest } = useGuestGate();
  const owner = useRef<symbol>(undefined);
  if (owner.current === undefined) owner.current = Symbol('sidebar-live');

  // Claim and first publication are separate layout effects in declaration
  // order. They run in one commit, while getTier remains `baseline` until the
  // publication lands, so there is no baseline -> empty-live paint.
  useLayoutEffect(() => {
    if (!isGuest) return store.claimLive(owner.current!);
  }, [store, isGuest]);
  useLayoutEffect(() => {
    if (!isGuest) store.publishLive(owner.current!, value);
  }, [store, value, isGuest]);
}

/** Publish route-owned frame behavior without putting streamed value in React context. */
export function useSidebarChrome(
  chrome: Partial<SidebarChrome>,
  scope: SidebarChromeScope,
): void {
  const store = useSidebarStore();
  const pathname = usePathname();
  const active = sidebarChromeScopeMatches(scope, pathname);
  const owner = useRef<symbol>(undefined);
  if (owner.current === undefined) owner.current = Symbol('sidebar-chrome');

  useLayoutEffect(() => {
    if (!active) return;
    return (): void => store.clearChrome(owner.current!);
  }, [store, active, scope]);
  useLayoutEffect(() => {
    if (active) store.publishChrome(owner.current!, chrome, scope);
  }, [store, chrome, active, scope]);
}

export function useSidebarDrawer(): {
  open(): void;
  close(): void;
} {
  const store = useSidebarStore();
  return {
    open: store.openDrawer,
    close: store.closeDrawer,
  };
}

/**
 * Client-side navigation for the rail's anchors. A full document load re-runs
 * every provider, refetches the rail, and re-parses the app bundle; the rail
 * persists across a client navigation, so its links route through Next.
 * `undefined` where no provider owns a router: anchors then navigate natively.
 */
export function useSidebarNavigateHref(): ((href: string) => void) | undefined {
  return useContext(SidebarNavigateHrefContext);
}

export function useSidebarSnapshot(): RemoteControlSessionShellState | null {
  const store = useSidebarStore();
  return useSyncExternalStore(
    store.subscribeValue,
    () => store.getValue().snapshot,
    () => store.getValue().snapshot,
  );
}

const NO_SUBSCRIPTION = (): (() => void) => (): void => {};

/**
 * The rail's snapshot where a sidebar provider is mounted, else `null`, for
 * surfaces that can reuse what the rail already loaded but also render
 * outside the signed-in frame (and in tests without it).
 */
export function useOptionalSidebarSnapshot(): RemoteControlSessionShellState | null {
  const store = useContext(SidebarStoreContext);
  const read = (): RemoteControlSessionShellState | null =>
    store === null ? null : store.getValue().snapshot;
  return useSyncExternalStore(
    store === null ? NO_SUBSCRIPTION : store.subscribeValue,
    read,
    read,
  );
}

export function useSidebarValue(): SidebarValue {
  const store = useSidebarStore();
  return useSyncExternalStore(
    store.subscribeValue,
    store.getValue,
    store.getValue,
  );
}

export function useSidebarChromeValue(): SidebarChrome {
  const store = useSidebarStore();
  const pathname = usePathname();
  return useSyncExternalStore(
    store.subscribeChrome,
    () => store.getChrome(pathname),
    () => store.getChrome(pathname),
  );
}

export function useSidebarDrawerOpen(): boolean {
  const store = useSidebarStore();
  return useSyncExternalStore(
    store.subscribeDrawer,
    store.getDrawerOpen,
    store.getDrawerOpen,
  );
}

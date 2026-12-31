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

export function useSidebarLiveSource(value: SidebarValueInput): void {
  const store = useSidebarStore();
  const { isGuest } = useGuestGate();
  const owner = useRef<symbol>(undefined);
  if (owner.current === undefined) owner.current = Symbol('sidebar-live');

  useLayoutEffect(() => {
    if (!isGuest) return store.claimLive(owner.current!);
  }, [store, isGuest]);
  useLayoutEffect(() => {
    if (!isGuest) store.publishLive(owner.current!, value);
  }, [store, value, isGuest]);
}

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

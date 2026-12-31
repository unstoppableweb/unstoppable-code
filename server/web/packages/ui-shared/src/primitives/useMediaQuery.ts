import { useCallback, useContext, useSyncExternalStore } from 'react';
import {
  DEFAULT_LAYOUT_TIER,
  MOBILE_MEDIA_QUERY,
  PHONE_MEDIA_QUERY,
  isMobileLayoutTier,
  isPhoneLayoutTier,
  type LayoutTier,
} from '../lib/layout-tier';
import { LayoutTierContext } from './LayoutTierProvider';

function hasMatchMedia(): boolean {
  return (
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
  );
}

interface QuerySubscription {
  list: MediaQueryList;
  listeners: Set<() => void>;
  notify: () => void;
}

const mediaQueryListCache = new Map<string, MediaQueryList>();
const querySubscriptions = new Map<string, QuerySubscription>();
let cachedMatchMedia: typeof window.matchMedia | null = null;

function syncCacheOwner(): void {
  if (window.matchMedia === cachedMatchMedia) {
    return;
  }
  for (const subscription of querySubscriptions.values()) {
    subscription.list.removeEventListener('change', subscription.notify);
  }
  querySubscriptions.clear();
  mediaQueryListCache.clear();
  cachedMatchMedia = window.matchMedia;
}

function getMediaQueryList(query: string): MediaQueryList | null {
  if (!hasMatchMedia()) {
    return null;
  }
  syncCacheOwner();
  const cached = mediaQueryListCache.get(query);
  if (cached) {
    return cached;
  }
  const created = window.matchMedia(query);
  mediaQueryListCache.set(query, created);
  return created;
}

function queryMatches(query: string): boolean {
  return getMediaQueryList(query)?.matches ?? false;
}

function subscribeToQuery(
  query: string,
  onStoreChange: () => void,
): () => void {
  const list = getMediaQueryList(query);
  if (!list) {
    return (): void => {};
  }

  let subscription = querySubscriptions.get(query);
  if (!subscription) {
    const listeners = new Set<() => void>();
    const notify = (): void => {
      for (const listener of Array.from(listeners)) {
        listener();
      }
    };
    subscription = { list, listeners, notify };
    list.addEventListener('change', notify);
    querySubscriptions.set(query, subscription);
  }
  subscription.listeners.add(onStoreChange);

  return (): void => {
    const active = querySubscriptions.get(query);
    if (!active) {
      return;
    }
    active.listeners.delete(onStoreChange);
    if (active.listeners.size === 0) {
      active.list.removeEventListener('change', active.notify);
      querySubscriptions.delete(query);
    }
  };
}

export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (onStoreChange: () => void): (() => void) => {
      return subscribeToQuery(query, onStoreChange);
    },
    [query],
  );

  const getSnapshot = useCallback((): boolean => {
    return queryMatches(query);
  }, [query]);

  const getServerSnapshot = (): boolean => false;

  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

export function useLayoutTier(): LayoutTier {
  const seededTier = useContext(LayoutTierContext);

  const subscribe = useCallback((onStoreChange: () => void): (() => void) => {
    if (!hasMatchMedia()) {
      return (): void => {};
    }
    const unsubscribePhone = subscribeToQuery(PHONE_MEDIA_QUERY, onStoreChange);
    const unsubscribeMobile = subscribeToQuery(
      MOBILE_MEDIA_QUERY,
      onStoreChange,
    );
    return (): void => {
      unsubscribePhone();
      unsubscribeMobile();
    };
  }, []);

  const getSnapshot = useCallback((): LayoutTier => {
    if (!hasMatchMedia()) {
      return seededTier ?? DEFAULT_LAYOUT_TIER;
    }
    if (queryMatches(PHONE_MEDIA_QUERY)) {
      return 'phone';
    }
    return queryMatches(MOBILE_MEDIA_QUERY) ? 'tablet' : 'desktop';
  }, [seededTier]);

  const getServerSnapshot = useCallback((): LayoutTier => {
    return seededTier ?? DEFAULT_LAYOUT_TIER;
  }, [seededTier]);

  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}

export function useIsMobile(): boolean {
  return isMobileLayoutTier(useLayoutTier());
}

export function useIsPhone(): boolean {
  return isPhoneLayoutTier(useLayoutTier());
}

export function isCoarsePointerNow(): boolean {
  return hasMatchMedia() && window.matchMedia('(pointer: coarse)').matches;
}

'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useSettingsClient } from '../../host';
import { useSettingsErrorCopy } from '../../errors';
import type { MemberPagedLoader } from './profile-api';
import type { SettingsFailure } from '../../errors';

export const MEMBER_PROFILE_ERROR_SCOPE =
  'settings.organization.member-profile';

export interface MemberPagedResourceState<T> {
  items: T[];
  initialLoaded: boolean;
  loadingMore: boolean;
  error: SettingsFailure | null;
  hasMore: boolean;
  loadMore: () => Promise<void>;
  retry: () => void;
}

export function useMemberPagedResource<T extends { id: string }>(
  orgId: string,
  userId: string,
  loader: MemberPagedLoader<T>,
): MemberPagedResourceState<T> {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy(MEMBER_PROFILE_ERROR_SCOPE);
  const [reloadToken, setReloadToken] = useState(0);
  const [items, setItems] = useState<T[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [initialLoaded, setInitialLoaded] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<SettingsFailure | null>(null);
  const fetchingRef = useRef(false);
  const generationRef = useRef(0);

  useEffect(() => {
    generationRef.current += 1;
    let ignore = false;
    void (async (): Promise<void> => {
      setItems([]);
      setNextCursor(null);
      setLoadingMore(false);
      setInitialLoaded(false);
      setError(null);
      try {
        const page = await loader(client, orgId, userId);
        if (!ignore) {
          setItems(page.items);
          setNextCursor(page.nextCursor);
        }
      } catch (err: unknown) {
        if (!ignore) {
          setError(errorCopy.loadFailure(err));
          setItems([]);
          setNextCursor(null);
        }
      } finally {
        if (!ignore) {
          setInitialLoaded(true);
        }
      }
    })();
    return (): void => {
      ignore = true;
      fetchingRef.current = false;
    };
  }, [client, orgId, userId, loader, errorCopy, reloadToken]);

  const loadMore = useCallback(async (): Promise<void> => {
    if (fetchingRef.current || nextCursor === null) {
      return;
    }
    const generation = generationRef.current;
    fetchingRef.current = true;
    setLoadingMore(true);
    setError(null);
    try {
      const page = await loader(client, orgId, userId, nextCursor);
      if (generationRef.current !== generation) {
        return;
      }
      setItems((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        return [...prev, ...page.items.filter((item) => !seen.has(item.id))];
      });
      setNextCursor(page.nextCursor);
    } catch (err: unknown) {
      if (generationRef.current === generation) {
        setError(errorCopy.loadFailure(err));
      }
    } finally {
      if (generationRef.current === generation) {
        fetchingRef.current = false;
        setLoadingMore(false);
      }
    }
  }, [client, orgId, userId, loader, errorCopy, nextCursor]);

  const hasItems = items.length > 0;
  const retry = useCallback((): void => {
    if (hasItems && nextCursor !== null) {
      void loadMore();
      return;
    }
    setReloadToken((token) => token + 1);
  }, [hasItems, nextCursor, loadMore]);

  return {
    items,
    initialLoaded,
    loadingMore,
    error,
    hasMore: nextCursor !== null,
    loadMore,
    retry,
  };
}

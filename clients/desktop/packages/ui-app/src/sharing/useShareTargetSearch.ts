'use client';

import { useEffect, useRef, useState } from 'react';
import type {
  CanopyOrganizationSummary,
  CanopyTeamSummary,
} from '@canopy/protocol/pipelines';
import type { ShareTarget } from '@canopy/ui-shared/components';

export const SHARE_TARGET_SEARCH_DEBOUNCE_MS = 250;

export interface UseShareTargetSearchOptions<T> {
  readonly enabled: boolean;
  readonly load: (query?: string) => Promise<readonly T[]>;
  readonly resetKey?: string | null;
  readonly debounceMs?: number;
  readonly formatError?: (error: unknown) => string;
}

export interface ShareTargetSearchState<T> {
  readonly search: string;
  readonly setSearch: (next: string) => void;
  readonly items: readonly T[] | null;
  readonly resultQuery: string | null;
  readonly loading: boolean;
  readonly error: string | null;
}

const FALLBACK_ERROR = 'Something went wrong. Try again.';

function defaultFormatError(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  if (typeof error === 'string' && error.length > 0) {
    return error;
  }
  return FALLBACK_ERROR;
}

export function useShareTargetSearch<T>({
  enabled,
  load,
  resetKey = null,
  debounceMs = SHARE_TARGET_SEARCH_DEBOUNCE_MS,
  formatError = defaultFormatError,
}: UseShareTargetSearchOptions<T>): ShareTargetSearchState<T> {
  const [search, setSearch] = useState('');
  const [debounced, setDebounced] = useState('');
  const [items, setItems] = useState<readonly T[] | null>(null);
  const [resultQuery, setResultQuery] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestSeq = useRef(0);
  const formatErrorRef = useRef(formatError);
  formatErrorRef.current = formatError;

  useEffect(() => {
    const handle = setTimeout(() => {
      setDebounced(search.trim());
    }, debounceMs);
    return (): void => clearTimeout(handle);
  }, [search, debounceMs]);

  useEffect(() => {
    if (!enabled) {
      requestSeq.current += 1;
      setLoading(false);
      setError(null);
      setResultQuery(null);
      return undefined;
    }
    const seq = ++requestSeq.current;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setResultQuery(null);
    load(debounced.length > 0 ? debounced : undefined)
      .then((result) => {
        if (cancelled || seq !== requestSeq.current) return;
        setItems(result);
        setResultQuery(debounced);
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (cancelled || seq !== requestSeq.current) return;
        setError(formatErrorRef.current(cause));
        setItems([]);
        setLoading(false);
      });
    return (): void => {
      cancelled = true;
    };
  }, [enabled, debounced, load, resetKey]);

  return { search, setSearch, items, resultQuery, loading, error };
}

export function toShareTarget(
  target:
    | Pick<CanopyTeamSummary, 'id' | 'name' | 'organization' | 'memberCount'>
    | Pick<CanopyOrganizationSummary, 'id' | 'name' | 'memberCount'>,
): ShareTarget {
  const memberCount =
    target.memberCount === undefined ? {} : { memberCount: target.memberCount };
  if ('organization' in target) {
    return {
      id: target.id,
      name: target.name,
      organizationId: target.organization.id,
      secondaryLabel: target.organization.name,
      ...memberCount,
    };
  }
  return { id: target.id, name: target.name, ...memberCount };
}

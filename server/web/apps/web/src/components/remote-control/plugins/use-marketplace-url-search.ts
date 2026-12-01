'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';

const DEBOUNCE_MS = 250;

/** The same trim + cap the server applies, so echoes compare equal. */
function normalizeQuery(query: string): string {
  return query.trim().slice(0, 100);
}

export interface MarketplaceUrlSearch {
  /** The text in the box; may be ahead of the served query. */
  input: string;
  /** Typing: updates the box now and the URL after a pause. */
  setInput: (value: string) => void;
  /** Enter: updates the URL immediately. */
  submit: (value: string) => void;
  clear: () => void;
}

/**
 * Server-backed Marketplace search: the box is local state, the list is
 * whatever the server rendered for `?q=`.
 *
 * `query` is the normalized query the server rendered. `hrefForQuery` builds
 * the destination for an edited query; it must drop `page`, so an edited
 * search always starts at its first page.
 */
export function useMarketplaceUrlSearch({
  query,
  hrefForQuery,
}: {
  query: string;
  hrefForQuery: (normalizedQuery: string) => string;
}): MarketplaceUrlSearch {
  const router = useRouter();
  const [input, setInputState] = useState(query);
  const [previousQuery, setPreviousQuery] = useState(query);
  // Queries this hook asked the server for whose render has not come back
  // yet, oldest first. When a server render echoes one of them the user may
  // already have typed further, so the box is left alone and that request
  // (plus any older one the router superseded) is consumed. A query that is
  // NOT outstanding is an external navigation (tab, Back, Forward) and
  // re-seeds the box.
  const [outstanding, setOutstanding] = useState<readonly string[]>([]);
  if (previousQuery !== query) {
    setPreviousQuery(query);
    const echoed = outstanding.indexOf(query);
    if (echoed === -1) {
      setInputState(query);
      setOutstanding([]);
    } else {
      setOutstanding(outstanding.slice(echoed + 1));
    }
  }
  // Mirrors for the debounce callback: a pending search whose text is no
  // longer in the box (an external navigation reset it) must not fire.
  const latestInput = useRef(input);
  const servedQuery = useRef(query);
  // The last query asked of the server and not yet echoed. A new request is
  // compared with THIS, not with the served query: clearing the box while an
  // earlier search is still in flight must still ask for the empty query, and
  // submitting the same text twice must not ask twice.
  const latestRequested = useRef<string | null>(null);
  useEffect(() => {
    latestInput.current = input;
    servedQuery.current = query;
    if (outstanding.length === 0) latestRequested.current = null;
  }, [input, outstanding, query]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancel = useCallback((): void => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  useEffect(() => cancel, [cancel]);

  const navigate = useCallback(
    (value: string): void => {
      const normalized = normalizeQuery(value);
      if (normalized === (latestRequested.current ?? servedQuery.current))
        return;
      latestRequested.current = normalized;
      setOutstanding((pending) => [...pending, normalized]);
      router.replace(hrefForQuery(normalized));
    },
    [hrefForQuery, router],
  );
  const setInput = useCallback(
    (value: string): void => {
      setInputState(value);
      cancel();
      timer.current = setTimeout(() => {
        timer.current = null;
        if (latestInput.current !== value) return;
        navigate(value);
      }, DEBOUNCE_MS);
    },
    [cancel, navigate],
  );
  const submit = useCallback(
    (value: string): void => {
      cancel();
      navigate(value);
    },
    [cancel, navigate],
  );
  const clear = useCallback((): void => {
    setInputState('');
    submit('');
  }, [submit]);

  return { input, setInput, submit, clear };
}

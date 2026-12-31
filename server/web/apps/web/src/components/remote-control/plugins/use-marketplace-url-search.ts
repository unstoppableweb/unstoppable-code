'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';

const DEBOUNCE_MS = 250;

function normalizeQuery(query: string): string {
  return query.trim().slice(0, 100);
}

export interface MarketplaceUrlSearch {
  input: string;
  setInput: (value: string) => void;
  submit: (value: string) => void;
  clear: () => void;
}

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
  const latestInput = useRef(input);
  const servedQuery = useRef(query);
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

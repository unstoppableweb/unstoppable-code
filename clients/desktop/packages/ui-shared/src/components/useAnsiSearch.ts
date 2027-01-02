import { useCallback, useRef, useState } from 'react';

interface AnsiSearchResult {
  query: string;
  setQuery: (q: string) => void;
  currentIndex: number;
  totalCount: number;
  goToNext: () => void;
  goToPrevious: () => void;
  close: () => void;

  ansiSearchQuery: string;
  ansiActiveMatchIndex: number;
  ansiOnMatchCountChange: (count: number) => void;
}

export function useAnsiSearch(): AnsiSearchResult {
  const [query, setQueryRaw] = useState('');
  const [totalCount, setTotalCount] = useState(0);
  const [currentIndex, setCurrentIndex] = useState(-1);
  const totalCountRef = useRef(0);

  const setQuery = useCallback((q: string): void => {
    setQueryRaw(q);
    setCurrentIndex(q.length >= 2 ? 0 : -1);
    if (q.length < 2) {
      setTotalCount(0);
      totalCountRef.current = 0;
    }
  }, []);

  const ansiOnMatchCountChange = useCallback((count: number): void => {
    totalCountRef.current = count;
    setTotalCount(count);
    setCurrentIndex((prev) => {
      if (count === 0) return -1;
      if (prev < 0) return 0;
      return prev >= count ? count - 1 : prev;
    });
  }, []);

  const goToNext = useCallback((): void => {
    const count = totalCountRef.current;
    if (count === 0) return;
    setCurrentIndex((prev) => (prev + 1) % count);
  }, []);

  const goToPrevious = useCallback((): void => {
    const count = totalCountRef.current;
    if (count === 0) return;
    setCurrentIndex((prev) => (prev - 1 + count) % count);
  }, []);

  const close = useCallback((): void => {
    setQueryRaw('');
    setTotalCount(0);
    setCurrentIndex(-1);
    totalCountRef.current = 0;
  }, []);

  return {
    query,
    setQuery,
    currentIndex,
    totalCount,
    goToNext,
    goToPrevious,
    close,
    ansiSearchQuery: query,
    ansiActiveMatchIndex: currentIndex,
    ansiOnMatchCountChange,
  };
}

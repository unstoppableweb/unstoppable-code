import { useEffect } from 'react';

export function useClearNewestPageError(
  needsNewestPage: boolean,
  setPageError: (error: null) => void,
): void {
  useEffect(() => {
    if (!needsNewestPage) setPageError(null);
  }, [needsNewestPage, setPageError]);
}

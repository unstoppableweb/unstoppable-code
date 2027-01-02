'use client';

import { useCallback, useEffect, useState } from 'react';

const UNBOUND = Symbol('unbound');

interface HeldMessage {
  readonly message: string;
  readonly review: string | undefined | typeof UNBOUND;
}

export interface ReviewBoundMessage {
  readonly message: string | null;
  readonly unbound: boolean;
  readonly set: (message: string | null) => void;
}

export function useReviewBoundMessage(
  reviewRevision: string | undefined,
): ReviewBoundMessage {
  const [held, setHeld] = useState<HeldMessage | null>(null);
  useEffect(() => {
    if (held === null) return;
    if (held.review === UNBOUND)
      setHeld({ message: held.message, review: reviewRevision });
    else if (held.review !== reviewRevision) setHeld(null);
  }, [held, reviewRevision]);
  const set = useCallback((message: string | null): void => {
    setHeld(message === null ? null : { message, review: UNBOUND });
  }, []);
  const unbound = held?.review === UNBOUND;
  const shown =
    held !== null && (unbound || held.review === reviewRevision)
      ? held.message
      : null;
  return { message: shown, unbound, set };
}

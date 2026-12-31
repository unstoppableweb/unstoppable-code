'use client';

import { useCallback, useEffect, useState } from 'react';

// Not yet bound: set in this commit, before the review it lands beside is known.
const UNBOUND = Symbol('unbound');

interface HeldMessage {
  readonly message: string;
  readonly review: string | undefined | typeof UNBOUND;
}

export interface ReviewBoundMessage {
  /** The message to show now, or null. */
  readonly message: string | null;
  /** Set in the latest commit and not yet bound to a review. */
  readonly unbound: boolean;
  readonly set: (message: string | null) => void;
}

/**
 * CAN-9777 rule 2: a share failure shows beside the review it applies to.
 * A host that refreshes its review and then throws sets both in one render,
 * so the message binds, after the commit that first shows it, to the review
 * on screen then (the refreshed one). A newer review hides it at once and
 * clears it. Without a review revision (`undefined` throughout) it stays
 * until it is replaced or cleared.
 */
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

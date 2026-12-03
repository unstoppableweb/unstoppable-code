/** Someone waiting for a refetch's rows, by the reload revision it asked for. */
export interface ListingWaiter {
  readonly revision: number;
  /** `listed`: the rows were published; false when the read failed. */
  readonly settle: (listed: boolean) => void;
}

/** Settles the waiters `revision` answers; returns the ones still waiting. */
export function settleListingWaiters(
  waiters: readonly ListingWaiter[],
  revision: number,
  listed: boolean,
): ListingWaiter[] {
  return waiters.filter((waiter) => {
    if (waiter.revision > revision) return true;
    waiter.settle(listed);
    return false;
  });
}

/**
 * Whether the listing `revision` asked for was published: false when its
 * read fails or has not landed within `timeoutMs`.
 */
export function awaitListedRevision(
  wait: (waiter: ListingWaiter) => void,
  revision: number,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    wait({
      revision,
      settle: (listed) => {
        clearTimeout(timer);
        resolve(listed);
      },
    });
  });
}

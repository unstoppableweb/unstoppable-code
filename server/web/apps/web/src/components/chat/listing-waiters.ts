export interface ListingWaiter {
  readonly revision: number;
  readonly settle: (listed: boolean) => void;
}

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

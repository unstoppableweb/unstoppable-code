/**
 * Coalesces concurrent builds by key while keeping every result fresh: a
 * call made while a build for its key runs joins the one build queued behind
 * it, so a burst costs at most two builds per key and every caller gets a
 * build that started after its request.
 *
 * Contract:
 * - The queued build runs the first queuer's `build`. Callers may share a key
 *   only when their closures are interchangeable.
 * - A key's slot is deleted once nothing runs or waits for it, so keys that
 *   carry ids never accumulate.
 * - A synchronous throw from `build` becomes a rejection. A rejection reaches
 *   every caller joined to that build, frees the slot, and still starts the
 *   queued build; the coalescer's own chains never leave an unhandled
 *   rejection.
 * - The queued build starts after the running one has fully settled, from a
 *   continuation the queuer registered, so it runs in the queuer's
 *   async-local context, never inside the previous build's scope (a W5 read
 *   view, for example). A build that must run outside a scope should not be
 *   queued from inside one.
 *
 * Not `single-flight.ts`: that joins the running call, so a joiner can get a
 * result that started before its request.
 */
export function createFreshCoalescer<T>(): (
  key: string,
  build: () => Promise<T>,
) => Promise<T> {
  const slots = new Map<
    string,
    { readonly running: Promise<T>; next: Promise<T> | null }
  >();

  const start = (key: string, build: () => Promise<T>): Promise<T> => {
    // An async wrapper starts `build` synchronously and turns a synchronous
    // throw into a rejection.
    const running = (async (): Promise<T> => build())();
    const slot: { readonly running: Promise<T>; next: Promise<T> | null } = {
      running,
      next: null,
    };
    slots.set(key, slot);
    const settle = (): void => {
      if (slots.get(key) === slot) slots.delete(key);
    };
    void running.then(settle, settle);
    return running;
  };

  return (key, build) => {
    const slot = slots.get(key);
    if (!slot) return start(key, build);
    // Registered after `settle` above, so the finished slot is freed before
    // the queued build claims the key.
    slot.next ??= slot.running.then(
      () => start(key, build),
      () => start(key, build),
    );
    return slot.next;
  };
}

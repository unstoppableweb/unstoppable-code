export function createFreshCoalescer<T>(): (
  key: string,
  build: () => Promise<T>,
) => Promise<T> {
  const slots = new Map<
    string,
    { readonly running: Promise<T>; next: Promise<T> | null }
  >();

  const start = (key: string, build: () => Promise<T>): Promise<T> => {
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
    slot.next ??= slot.running.then(
      () => start(key, build),
      () => start(key, build),
    );
    return slot.next;
  };
}

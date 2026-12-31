export function createListenerFanout<T>(
  attach: (dispatch: (value: T) => void) => () => void,
): (listener: (value: T) => void) => () => void {
  const subscribers = new Set<{ listener: (value: T) => void }>();
  let detach: (() => void) | null = null;
  const dispatch = (value: T): void => {
    for (const subscriber of Array.from(subscribers)) {
      try {
        subscriber.listener(value);
      } catch (error) {
        queueMicrotask(() => {
          throw error;
        });
      }
    }
  };
  return (listener) => {
    const subscriber = { listener };
    subscribers.add(subscriber);
    if (!detach) detach = attach(dispatch);
    return (): void => {
      if (!subscribers.delete(subscriber)) return;
      if (subscribers.size > 0 || !detach) return;
      const remove = detach;
      detach = null;
      remove();
    };
  };
}

export interface ThrottledFn<Args extends unknown[]> {
  (...args: Args): void;
  cancel: () => void;
}

export function throttleTrailing<Args extends unknown[]>(
  fn: (...args: Args) => void,
  waitMs: number,
): ThrottledFn<Args> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastCallTime: number | null = null;
  let pendingArgs: Args | null = null;

  const invoke = (args: Args): void => {
    lastCallTime = Date.now();
    fn(...args);
  };

  const call = (...args: Args): void => {
    const now = Date.now();
    if (lastCallTime === null || now - lastCallTime >= waitMs) {
      pendingArgs = null;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      invoke(args);
      return;
    }

    pendingArgs = args;
    if (timer !== null) {
      return;
    }
    const remaining = waitMs - (now - lastCallTime);
    timer = setTimeout(
      () => {
        timer = null;
        if (pendingArgs !== null) {
          const argsToRun = pendingArgs;
          pendingArgs = null;
          invoke(argsToRun);
        }
      },
      Math.max(0, remaining),
    );
  };

  const cancel = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    pendingArgs = null;
  };

  const throttled: ThrottledFn<Args> = Object.assign(call, { cancel });
  return throttled;
}

const STARTUP_WINDOW_WAIT_MS = 5_000;

export interface StartupWindowWait {
  hold(step: Promise<unknown>): Promise<boolean>;
  overran(): boolean;
  catchUp(refresh: () => Promise<unknown>): Promise<void>;
  readonly cancel: () => void;
}

export function createStartupWindowWait(
  limitMs = STARTUP_WINDOW_WAIT_MS,
): StartupWindowWait {
  const unfinished: Promise<unknown>[] = [];
  const limit = new Promise<false>((resolve) => {
    setTimeout(() => resolve(false), limitMs).unref();
  });
  let cancelled = false;
  let cancel = (): void => undefined;
  const cancellation = new Promise<void>((resolve) => {
    cancel = (): void => {
      cancelled = true;
      resolve();
    };
  });
  return {
    hold: async (step): Promise<boolean> => {
      const finished = await Promise.race([step.then(() => true), limit]);
      if (!finished) unfinished.push(step);
      return finished;
    },
    overran: () => unfinished.length > 0,
    catchUp: async (refresh): Promise<void> => {
      await Promise.race([Promise.all(unfinished), cancellation]);
      if (!cancelled) await Promise.race([refresh(), cancellation]);
    },
    cancel,
  };
}

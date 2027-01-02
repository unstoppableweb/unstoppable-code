const FIRST_SEED_WAIT_MS = 10_000;

let expected = false;
let attempted = false;
let release: (() => void) | null = null;
let seedWindow: Promise<void> | null = null;

export function expectFirstMcpOAuthSeedAttempt(): void {
  expected = true;
}

export function noteMcpOAuthSeedAttempted(): void {
  attempted = true;
  release?.();
}

export function waitForFirstMcpOAuthSeedAttempt(
  signal?: AbortSignal,
): Promise<void> {
  if (!expected || attempted) return Promise.resolve();
  if (!seedWindow) {
    seedWindow = new Promise<void>((resolve) => {
      const pending: { timer?: ReturnType<typeof setTimeout> } = {};
      const done = (): void => {
        clearTimeout(pending.timer);
        release = null;
        attempted = true;
        resolve();
      };
      pending.timer = setTimeout(done, FIRST_SEED_WAIT_MS);
      pending.timer.unref?.();
      release = done;
    });
  }
  if (!signal) return seedWindow;
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const stop = (): void => resolve();
    signal.addEventListener('abort', stop, { once: true });
    void seedWindow?.then(() => {
      signal.removeEventListener('abort', stop);
      resolve();
    });
  });
}

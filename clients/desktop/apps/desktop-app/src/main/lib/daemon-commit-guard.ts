export async function withDaemonCommitGuard<T>(
  guard: ((() => boolean) & { readonly signal?: AbortSignal }) | undefined,
  run: (signal?: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!guard) return run(signal);
  const revoked = new AbortController();
  const signals = [revoked.signal];
  if (guard.signal) signals.push(guard.signal);
  if (signal) signals.push(signal);
  const lifetime = AbortSignal.any(signals);
  const check = (): void => {
    try {
      if (!guard()) revoked.abort();
    } catch (error) {
      revoked.abort(error);
    }
  };
  check();
  lifetime.throwIfAborted();
  const timer = setInterval(check, 10);
  timer.unref?.();
  try {
    return await run(lifetime);
  } finally {
    clearInterval(timer);
  }
}

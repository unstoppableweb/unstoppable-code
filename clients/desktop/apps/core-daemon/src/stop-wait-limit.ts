export const AGENT_TEXT_DELIVERY_STOP_WAIT_MS = 1_000;
export const REPLY_TEXT_STOP_WAIT_MS = 3_500;
export const STOPPED_MESSAGE_WITHDRAW_WAIT_MS = 1_000;

export function stopWaitLimit(
  ms: number,
  signal: AbortSignal,
): { readonly over: Promise<void>; clear(): void } {
  let clear = (): void => undefined;
  const over = new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const end = (): void => {
      clear();
      resolve();
    };
    const timer = setTimeout(end, ms);
    signal.addEventListener('abort', end, { once: true });
    clear = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', end);
    };
  });
  return { over, clear: () => clear() };
}

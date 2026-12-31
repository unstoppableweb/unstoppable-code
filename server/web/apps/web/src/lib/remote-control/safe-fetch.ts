export interface SafeFetchInit extends RequestInit {
  timeoutMs?: number;
}

export class SafeFetchTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`Request timed out after ${timeoutMs} ms.`);
    this.name = 'TimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

export function safeFetch(
  input: RequestInfo | URL,
  init?: SafeFetchInit,
): Promise<Response> {
  if (init?.timeoutMs === undefined) return fetch(input, init);
  const { timeoutMs, signal, ...rest } = init;
  return withDeadline(timeoutMs, signal, (deadlineSignal) =>
    fetch(input, { ...rest, signal: deadlineSignal }),
  );
}

export interface SafeFetchJsonResult {
  ok: boolean;
  status: number;
  body: unknown;
}

export function safeFetchJson(
  input: RequestInfo | URL,
  init: SafeFetchInit & { timeoutMs: number },
): Promise<SafeFetchJsonResult> {
  const { timeoutMs, signal, ...rest } = init;
  return withDeadline(timeoutMs, signal, async (deadlineSignal) => {
    const response = await fetch(input, { ...rest, signal: deadlineSignal });
    if (!response.ok) return { ok: false, status: response.status, body: null };
    const body: unknown = await response.json();
    return { ok: true, status: response.status, body };
  });
}

export function withDeadline<T>(
  timeoutMs: number,
  callerSignal: AbortSignal | null | undefined,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const abortFromCaller = (): void => controller.abort(callerSignal?.reason);
  if (callerSignal?.aborted) abortFromCaller();
  else callerSignal?.addEventListener('abort', abortFromCaller, { once: true });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    const onAbort = (): void => reject(controller.signal.reason);
    if (controller.signal.aborted) onAbort();
    else controller.signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(
      () => controller.abort(new SafeFetchTimeoutError(timeoutMs)),
      Math.max(0, timeoutMs),
    );
  });
  deadline.catch(() => undefined);

  return Promise.race([work(controller.signal), deadline]).finally(() => {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', abortFromCaller);
  });
}

/** `fetch` options plus an optional deadline for the response to start. */
export interface SafeFetchInit extends RequestInit {
  /**
   * Abort the request when no response has arrived within this many
   * milliseconds (response headers, for `safeFetch`; the whole JSON body, for
   * `safeFetchJson`). The returned promise rejects with a
   * {@link SafeFetchTimeoutError} even if the underlying transport ignores
   * the abort, so a hung request can never keep its caller waiting.
   */
  timeoutMs?: number;
}

/** Rejection reason for a {@link safeFetch} call that hit its `timeoutMs`. */
export class SafeFetchTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(`Request timed out after ${timeoutMs} ms.`);
    this.name = 'TimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

/**
 * A default `fetch` that never carries a detached `this`.
 *
 * Storing `globalThis.fetch` directly in a variable or instance property and
 * then calling it as a *member* (`this.fetchImpl(...)`, `obj.fetcher(...)`)
 * rebinds the receiver to the owning object. The browser's native `fetch`
 * requires its receiver to be the `Window`/`WorkerGlobalScope`, so such a call
 * throws `Failed to execute 'fetch' on 'Window': Illegal invocation` (CAN-1234:
 * the portal file viewer opened every file into this error screen).
 *
 * Wrapping the call in a plain module-level function keeps the correct global
 * receiver regardless of how the reference is later invoked, and it lets every
 * portal transport share one injectable default without an `as` cast on
 * `globalThis.fetch`.
 *
 * Pass `timeoutMs` to bound how long the caller waits for the response to
 * start; a caller-supplied `signal` still aborts the request.
 */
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

/** Outcome of {@link safeFetchJson}: the HTTP status and the parsed body. */
export interface SafeFetchJsonResult {
  ok: boolean;
  status: number;
  /** Parsed JSON for an `ok` response; `null` otherwise (body never read). */
  body: unknown;
}

/**
 * {@link safeFetch} plus the JSON body, with ONE deadline covering both. A
 * response whose headers arrive but whose body stalls still rejects with a
 * {@link SafeFetchTimeoutError} at `timeoutMs`, which `safeFetch` alone cannot
 * do: its deadline ends when the headers arrive. A body that is not valid
 * JSON rejects with the parse error.
 */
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

/**
 * Run `work` under an abort signal that fires at `timeoutMs` or when the
 * caller's own signal aborts. The returned promise rejects at that moment
 * even if `work` ignores the signal, so a hung transport can never keep its
 * caller waiting.
 */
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
  // Unhandled once the work settles first; the race below observes it.
  deadline.catch(() => undefined);

  return Promise.race([work(controller.signal), deadline]).finally(() => {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', abortFromCaller);
  });
}

import { parseDesktopSignInOptions } from '@canopy/protocol/canopy-server/desktop-sign-in';
import type { CoreCloudAccountSignInMethodsGetResult } from '@canopy/protocol/canopy-core';

/** Each options request's own bound, as the app's (a third of a sign-in step). */
export const CLOUD_SIGN_IN_METHODS_TIMEOUT_MS = 10_000;
/** A version-1 options body is well under 1 KiB; anything larger is not one. */
export const CLOUD_SIGN_IN_METHODS_MAX_BYTES = 64 * 1024;

/** The decoded body as JSON, or null when it is over the cap or not JSON. */
async function readCappedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > CLOUD_SIGN_IN_METHODS_MAX_BYTES) {
      void reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  try {
    // TextDecoder drops a leading BOM, as Response.json() does.
    return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));
  } catch {
    return null;
  }
}

/**
 * What the build's Cloud offers the in-app account screen (CAN-10018), read
 * without any credential from `GET /api/v1/desktop-auth/options`. A server
 * without the capability answers with a client error, which is final. No
 * answer or a server error (a proxy during a deploy) is tried once more
 * before falling back, so a transient failure doesn't hide the account
 * screen. Each attempt, body included, is bounded; an unused body is
 * cancelled. Only the caller's abort rejects.
 */
export async function readCloudSignInMethods(
  baseUrl: string | null,
  fetcher: typeof fetch,
  signal: AbortSignal,
): Promise<CoreCloudAccountSignInMethodsGetResult> {
  if (baseUrl === null) return { kind: 'legacy' };
  const url = `${baseUrl}/api/v1/desktop-auth/options`;
  for (let attempt = 1; ; attempt += 1) {
    signal.throwIfAborted();
    // A timer rather than AbortSignal.timeout, so tests can advance it.
    const bound = new AbortController();
    const timer = setTimeout(
      () => bound.abort(),
      CLOUD_SIGN_IN_METHODS_TIMEOUT_MS,
    );
    let status: number;
    let body: unknown = null;
    try {
      const response = await fetcher(url, {
        headers: { Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.any([signal, bound.signal]),
      });
      status = response.status;
      // A body that fails mid-stream (the bound, a reset) is retried like no
      // answer; an oversized or non-JSON body is final.
      if (response.ok) body = await readCappedJson(response);
      else void response.body?.cancel().catch(() => undefined);
    } catch {
      signal.throwIfAborted();
      if (attempt < 2) continue;
      return { kind: 'legacy' };
    } finally {
      clearTimeout(timer);
    }
    signal.throwIfAborted();
    if (status >= 500 && attempt < 2) continue;
    if (status < 200 || status > 299) return { kind: 'legacy' };
    const options = parseDesktopSignInOptions(body);
    return options ? { kind: 'direct', options } : { kind: 'legacy' };
  }
}

/** Callers waiting on the shared read at once; any more answer `legacy`. */
export const CLOUD_SIGN_IN_METHODS_MAX_WAITERS = 32;

type Waiter = {
  readonly resolve: (result: CoreCloudAccountSignInMethodsGetResult) => void;
  readonly reject: (error: unknown) => void;
};

/**
 * One options read at a time for the whole daemon: concurrent callers share
 * it, so direct readers cannot fan out requests to the Cloud. The shared read
 * runs on the daemon's request lifetime. A caller's abort removes only its own
 * wait at once; at most {@link CLOUD_SIGN_IN_METHODS_MAX_WAITERS} callers wait,
 * and one more answers `legacy` without waiting.
 */
export function createCloudSignInMethodsReader(
  baseUrl: string | null,
  fetcher: typeof fetch,
  lifetime: AbortSignal,
): (signal: AbortSignal) => Promise<CoreCloudAccountSignInMethodsGetResult> {
  const waiters = new Set<Waiter>();
  let reading = false;
  const settle = (
    outcome:
      | { readonly ok: CoreCloudAccountSignInMethodsGetResult }
      | { readonly error: unknown },
  ): void => {
    reading = false;
    const settled = [...waiters];
    waiters.clear();
    for (const waiter of settled)
      if ('ok' in outcome) waiter.resolve(outcome.ok);
      else waiter.reject(outcome.error);
  };
  return (signal) => {
    signal.throwIfAborted();
    if (waiters.size >= CLOUD_SIGN_IN_METHODS_MAX_WAITERS)
      return Promise.resolve({ kind: 'legacy' });
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        waiters.delete(waiter);
        reject(
          signal.reason instanceof Error
            ? signal.reason
            : new Error('The sign-in methods read was cancelled.'),
        );
      };
      const waiter: Waiter = {
        resolve: (result) => {
          signal.removeEventListener('abort', onAbort);
          resolve(result);
        },
        reject: (error) => {
          signal.removeEventListener('abort', onAbort);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      };
      waiters.add(waiter);
      signal.addEventListener('abort', onAbort, { once: true });
      if (reading) return;
      reading = true;
      readCloudSignInMethods(baseUrl, fetcher, lifetime).then(
        (ok) => settle({ ok }),
        (error: unknown) => settle({ error }),
      );
    });
  };
}

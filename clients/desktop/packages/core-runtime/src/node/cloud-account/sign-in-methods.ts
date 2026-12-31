import { parseDesktopSignInOptions } from '@canopy/protocol/canopy-server/desktop-sign-in';
import type { CoreCloudAccountSignInMethodsGetResult } from '@canopy/protocol/canopy-core';

export const CLOUD_SIGN_IN_METHODS_TIMEOUT_MS = 10_000;
export const CLOUD_SIGN_IN_METHODS_MAX_BYTES = 64 * 1024;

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
    return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));
  } catch {
    return null;
  }
}

export async function readCloudSignInMethods(
  baseUrl: string | null,
  fetcher: typeof fetch,
  signal: AbortSignal,
): Promise<CoreCloudAccountSignInMethodsGetResult> {
  if (baseUrl === null) return { kind: 'legacy' };
  const url = `${baseUrl}/api/v1/desktop-auth/options`;
  for (let attempt = 1; ; attempt += 1) {
    signal.throwIfAborted();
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

export const CLOUD_SIGN_IN_METHODS_MAX_WAITERS = 32;

type Waiter = {
  readonly resolve: (result: CoreCloudAccountSignInMethodsGetResult) => void;
  readonly reject: (error: unknown) => void;
};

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

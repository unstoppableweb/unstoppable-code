import type { CloudSessionTerminalCredential } from '@canopy/protocol/cloud-session';
import type { CloudTerminalApi } from './sandbox-terminal-api';
export interface SandboxTerminalCredentialCache {
  acquire(options?: {
    wake?: boolean;
    signal?: AbortSignal;
  }): Promise<CloudSessionTerminalCredential>;
  invalidate(): void;
  peek(): CloudSessionTerminalCredential | undefined;
}
function forCaller<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const abort = (): void =>
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', abort, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', abort);
        reject(error);
      },
    );
    if (signal.aborted) abort();
  });
}
/** Caller-owned, memory-only cache. Invalidate on asleep or pre-open connection loss. */
export function createSandboxTerminalCredentialCache(deps: {
  chatId: string;
  api: CloudTerminalApi;
}): SandboxTerminalCredentialCache {
  let generation = 0;
  let cached: CloudSessionTerminalCredential | undefined;
  let pending: Promise<CloudSessionTerminalCredential> | undefined;
  return {
    acquire(options = {}): Promise<CloudSessionTerminalCredential> {
      if (options.signal?.aborted)
        return Promise.reject(
          options.signal.reason ?? new DOMException('Aborted', 'AbortError'),
        );
      if (cached) return Promise.resolve(cached);
      if (!pending) {
        const current = generation;
        pending = deps.api
          .mint(deps.chatId, {
            ...(options.wake === undefined ? {} : { wake: options.wake }),
          })
          .then(
            (credential) => {
              if (current === generation) {
                cached = credential;
                pending = undefined;
              }
              return credential;
            },
            (error: unknown) => {
              if (current === generation) pending = undefined;
              throw error;
            },
          );
      }
      return forCaller(pending, options.signal);
    },
    invalidate(): void {
      generation += 1;
      cached = undefined;
      pending = undefined;
    },
    peek(): CloudSessionTerminalCredential | undefined {
      return cached;
    },
  };
}

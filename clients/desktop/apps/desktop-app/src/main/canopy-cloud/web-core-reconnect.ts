import type { CloudChatsReconnectResult } from '@canopy/desktop-shared/types';

export const CLOUD_CHATS_RECONNECT_WINDOW_MS = 10_000;

export interface WebCoreReconnectOptions {
  readonly isEnabled: () => boolean;
  readonly currentAccountId: () => Promise<string | null>;
  readonly readCredentials: () => Promise<unknown>;
}

export function createWebCoreReconnect(
  options: WebCoreReconnectOptions,
): () => Promise<CloudChatsReconnectResult> {
  let last: {
    readonly accountId: string;
    readonly at: number;
    readonly result: Promise<CloudChatsReconnectResult>;
  } | null = null;

  async function check(): Promise<CloudChatsReconnectResult> {
    try {
      await options.readCredentials();
      return { ok: true };
    } catch {
      return { ok: false, reason: 'unauthenticated' };
    }
  }

  return async () => {
    if (!options.isEnabled()) return { ok: false, reason: 'disabled' };
    const accountId = await options.currentAccountId();
    if (accountId === null) return { ok: false, reason: 'unauthenticated' };
    const at = Date.now();
    if (
      last !== null &&
      last.accountId === accountId &&
      at - last.at < CLOUD_CHATS_RECONNECT_WINDOW_MS
    )
      return last.result;
    const result = check();
    last = { accountId, at, result };
    return result;
  };
}

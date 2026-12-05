'use client';

import { useEffect, useState } from 'react';
import {
  conversationV2AccountLifecycle,
  type ConversationV2Revocable,
} from '@/lib/cloud-client/conversation-v2-account-lifecycle';
import {
  createWebCoreConnection,
  WEB_CORE_KEEP_OPEN_CAP_MS,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';

/**
 * Closes the connection one microtask later, after the cleanups and
 * revocations that run in the same tick: the cloud terminals send their kills
 * on it (CAN-6094), and their hook's cleanup runs after this one's. A write
 * kept open lands first, for at most `capMs`; a sign-out never waits.
 */
export function closeWebCoreConnectionLater(
  connection: Pick<WebCoreConnection, 'close' | 'released'>,
  reason?: 'sign_out',
  capMs = WEB_CORE_KEEP_OPEN_CAP_MS,
): Promise<void> {
  return Promise.resolve().then(() => {
    const kept =
      reason === 'sign_out' ? null : (connection.released?.(capMs) ?? null);
    return kept
      ? kept.then(() => connection.close(reason))
      : connection.close(reason);
  });
}

/** Signs the connection out after the account's other bindings started revoking. */
export function webCoreSignOutBinding(
  connection: Pick<WebCoreConnection, 'close'>,
): ConversationV2Revocable {
  return {
    revokeAccount: () => closeWebCoreConnectionLater(connection, 'sign_out'),
  };
}

/**
 * One web core connection per signed-in account and auth generation
 * (CAN-6091), or null while the web core client is off. A new account,
 * a new auth generation, or a sign-out in any tab closes the previous one.
 */
export function useWebCoreConnection({
  enabled,
  accountKey,
  authGeneration,
}: {
  enabled: boolean;
  accountKey?: string;
  authGeneration?: string;
}): WebCoreConnection | null {
  const [owned, setOwned] = useState<{
    accountKey: string;
    authGeneration: string | undefined;
    connection: WebCoreConnection;
  }>();
  // Allocated in the committed effect: Strict Mode replays effects, and a
  // closed connection never reopens.
  useEffect(() => {
    if (!enabled || !accountKey) return;
    const connection = createWebCoreConnection();
    const unregister = authGeneration
      ? conversationV2AccountLifecycle.register(
          accountKey,
          authGeneration,
          webCoreSignOutBinding(connection),
        )
      : undefined;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- publish the newly owned resource after setup
    setOwned({ accountKey, authGeneration, connection });
    return () => {
      // Registered until it closes: a sign-out still cuts a save kept open past the page.
      void closeWebCoreConnectionLater(connection).finally(() =>
        unregister?.(),
      );
    };
  }, [enabled, accountKey, authGeneration]);
  return enabled &&
    owned !== undefined &&
    owned.accountKey === accountKey &&
    owned.authGeneration === authGeneration
    ? owned.connection
    : null;
}

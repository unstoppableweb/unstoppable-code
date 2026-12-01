'use client';

import { useEffect, useState } from 'react';
import {
  conversationV2AccountLifecycle,
  type ConversationV2Revocable,
} from '@/lib/cloud-client/conversation-v2-account-lifecycle';
import {
  createWebCoreConnection,
  type WebCoreConnection,
} from '@/lib/web-core-client/web-core-connection';

/**
 * Closes the connection one microtask later, after the cleanups and
 * revocations that run in the same tick: the cloud terminals send their kills
 * on it (CAN-6094), and their hook's cleanup runs after this one's.
 */
export function closeWebCoreConnectionLater(
  connection: Pick<WebCoreConnection, 'close'>,
  reason?: 'sign_out',
): Promise<void> {
  return Promise.resolve().then(() => connection.close(reason));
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
 * (CAN-6091), or null while `canopy-web-core-client` is off. A new account,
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
      unregister?.();
      void closeWebCoreConnectionLater(connection);
    };
  }, [enabled, accountKey, authGeneration]);
  return enabled &&
    owned !== undefined &&
    owned.accountKey === accountKey &&
    owned.authGeneration === authGeneration
    ? owned.connection
    : null;
}

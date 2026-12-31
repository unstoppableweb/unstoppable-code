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

export function webCoreSignOutBinding(
  connection: Pick<WebCoreConnection, 'close'>,
): ConversationV2Revocable {
  return {
    revokeAccount: () => closeWebCoreConnectionLater(connection, 'sign_out'),
  };
}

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

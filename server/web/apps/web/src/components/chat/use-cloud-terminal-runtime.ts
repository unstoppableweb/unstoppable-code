'use client';

import { useEffect, useRef, useState } from 'react';
import { conversationV2AccountLifecycle } from '@/lib/cloud-client/conversation-v2-account-lifecycle';
import {
  createCloudTerminalRuntime,
  type CloudTerminalRuntime,
} from '@/lib/cloud-client/terminal/cloud-terminal-runtime';
import type { DurableTerminalConnection } from '@canopy/app-state/core-cowork';

const NONE: readonly string[] = [];

export function useCloudTerminalRuntime({
  enabled,
  accountKey,
  authGeneration,
  discardWorktreeIds = NONE,
  durableTerminals = false,
}: {
  enabled: boolean;
  accountKey?: string;
  authGeneration?: string;
  discardWorktreeIds?: readonly string[];
  durableTerminals?: DurableTerminalConnection | null | false;
}): CloudTerminalRuntime | undefined {
  const discardRef = useRef(discardWorktreeIds);
  const durable = durableTerminals !== false;
  const connectionRef = useRef<DurableTerminalConnection | null>(null);
  useEffect(() => {
    connectionRef.current = durableTerminals || null;
  }, [durableTerminals]);
  const [owned, setOwned] = useState<{
    accountKey: string;
    authGeneration: string | undefined;
    runtime: CloudTerminalRuntime;
  }>();
  useEffect(() => {
    if (!enabled || !accountKey) return;
    const runtime = createCloudTerminalRuntime({
      accountKey,
      ...(durable
        ? { durableTerminals: () => connectionRef.current ?? undefined }
        : {}),
    });
    const discard = discardRef.current;
    discardRef.current = NONE;
    if (discard.length > 0)
      void runtime.purgeWorktrees(discard).catch(() => undefined);
    const unregister = authGeneration
      ? conversationV2AccountLifecycle.register(
          accountKey,
          authGeneration,
          runtime,
        )
      : undefined;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- publish the newly owned resource after setup
    setOwned({ accountKey, authGeneration, runtime });
    return () => {
      unregister?.();
      runtime.dispose();
    };
  }, [enabled, accountKey, authGeneration, durable]);
  return enabled &&
    owned?.accountKey === accountKey &&
    owned?.authGeneration === authGeneration
    ? owned?.runtime
    : undefined;
}

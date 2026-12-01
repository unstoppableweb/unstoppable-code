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
  /** Worktrees a combine moved before this page load: history discarded. */
  discardWorktreeIds?: readonly string[];
  /** As `useCloudWorkspaces`' input: `false` keeps the sandbox PTY socket. */
  durableTerminals?: DurableTerminalConnection | null | false;
}): CloudTerminalRuntime | undefined {
  const discardRef = useRef(discardWorktreeIds);
  const durable = durableTerminals !== false;
  // Read at every call, so the runtime outlives a replaced connection.
  const connectionRef = useRef<DurableTerminalConnection | null>(null);
  useEffect(() => {
    connectionRef.current = durableTerminals || null;
  }, [durableTerminals]);
  const [owned, setOwned] = useState<{
    accountKey: string;
    authGeneration: string | undefined;
    runtime: CloudTerminalRuntime;
  }>();
  // Allocate in the committed effect: Strict Mode can discard renders and
  // replay effects, and a disposed runtime must never be reused.
  useEffect(() => {
    if (!enabled || !accountKey) return;
    const runtime = createCloudTerminalRuntime({
      accountKey,
      ...(durable
        ? { durableTerminals: () => connectionRef.current ?? undefined }
        : {}),
    });
    // Discarded once, before any panel can read the runtime: a later
    // runtime (a new auth generation) must keep fresh history.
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
    // The runtime is an imperative external resource allocated only after commit.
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

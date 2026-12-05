import { useEffect, useState, useSyncExternalStore } from 'react';
import type {
  McpSignInSession,
  McpSignInSessions,
  McpSignInState,
} from '@canopy/app-state/mcp-sign-in';

const subscribeToNothing = (): (() => void) => () => undefined;
const noSnapshot = (): undefined => undefined;

export function useMcpSignInSession<Input>(
  sessions: McpSignInSessions<Input>,
  accountId: string | null | undefined,
  key: string | undefined,
  serverId?: string,
): { session?: McpSignInSession<Input>; state?: McpSignInState } {
  const [binding, setBinding] = useState<{
    accountId: string | null;
    key: string;
    serverId?: string;
    session: McpSignInSession<Input>;
  }>();
  useEffect(() => {
    if (accountId === undefined || key === undefined) return;
    const lease = sessions.open({ accountId, key, serverId });
    setBinding({ accountId, key, serverId, session: lease.session });
    return (): void => lease.close();
  }, [accountId, key, serverId, sessions]);
  const session =
    binding?.accountId === accountId &&
    binding?.key === key &&
    binding?.serverId === serverId
      ? binding?.session
      : undefined;
  const state = useSyncExternalStore(
    session?.store.subscribe ?? subscribeToNothing,
    session?.store.getState ?? noSnapshot,
    session?.store.getInitialState ?? noSnapshot,
  );
  return { session, state };
}

import { useEffect, useMemo, useRef, useState } from 'react';
import { mcpSignInTargetKey } from '@canopy/app-state/mcp-sign-in';
import type {
  DetectedMcpServerInfo,
  McpServerIndexEntry,
  McpHttpAuthHandler,
} from '@canopy/execution-engine/types/mcp-servers';
import { desktopMcpSignIn } from '@/lib/desktopMcpSignIn';
import { useCanopyCloudAccountState } from '@/hooks/useCanopyCloudAccountState';
import { mcpDeviceServerRevision } from './mcpDeviceTestTarget';

type Lease = ReturnType<typeof desktopMcpSignIn.open>;

export function useCuratedMcpRowSignIn(
  servers: readonly McpServerIndexEntry[],
  inventory: readonly DetectedMcpServerInfo[],
  authDefault: McpHttpAuthHandler | null,
): ReadonlyMap<string, Lease['session']> {
  const { account } = useCanopyCloudAccountState();
  const accountId = account ? (account.account?.id ?? null) : undefined;
  const leases = useRef(
    new Map<string, { scope: string; lease: Lease; dispose(): void }>(),
  );
  const [, render] = useState(0);
  const keys = useMemo(() => {
    const keys = new Map<string, { scope: string; serverId: string }>();
    if (accountId === undefined || authDefault === null) return keys;
    for (const server of inventory) {
      const { serverId, configId } = server;
      if (
        !serverId ||
        !configId ||
        !server.curatedKey ||
        !server.enabled ||
        server.scope === 'account' ||
        server.type !== 'http' ||
        server.httpAuthHandler !== 'canopy'
      )
        continue;
      const revision = mcpDeviceServerRevision(servers, serverId, configId);
      if (revision === null) continue;
      keys.set(mcpSignInTargetKey({ serverId, configId }), {
        scope: JSON.stringify([accountId, revision, authDefault]),
        serverId,
      });
    }
    return keys;
  }, [accountId, authDefault, inventory, servers]);
  useEffect(() => {
    const attached = leases.current;
    return (): void => {
      for (const entry of attached.values()) entry.dispose();
      attached.clear();
    };
  }, []);
  useEffect(() => {
    let changed = false;
    for (const [key, entry] of leases.current) {
      if (keys.get(key)?.scope === entry.scope) continue;
      entry.dispose();
      leases.current.delete(key);
      changed = true;
    }
    if (accountId !== undefined) {
      for (const [key, { scope, serverId }] of keys) {
        if (leases.current.has(key)) continue;
        const lease = desktopMcpSignIn.open({ key, accountId, serverId });
        const unsubscribe = lease.session.store.subscribe(() =>
          render((current) => current + 1),
        );
        leases.current.set(key, {
          scope,
          lease,
          dispose() {
            unsubscribe();
            lease.close();
          },
        });
        changed = true;
      }
    }
    if (changed) render((current) => current + 1);
  }, [accountId, keys]);
  return new Map(
    [...leases.current].flatMap(([key, entry]) =>
      keys.get(key)?.scope === entry.scope
        ? [[key, entry.lease.session] as const]
        : [],
    ),
  );
}

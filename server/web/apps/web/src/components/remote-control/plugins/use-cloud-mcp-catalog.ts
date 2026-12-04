'use client';

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { CuratedMcpServerEntry } from '@canopy/protocol/mcp-catalog';
import type { AccountMcpConnection } from '@canopy/protocol/mcp-servers';
import {
  accountMcpConnectionsOf,
  curatedMcpServersOf,
  fetchAccountMcpConnectionRead,
  fetchCloudCuratedMcpServers,
} from '@/lib/remote-control/cloud-mcp-service';
import {
  takeFirstScreen,
  useFirstScreen,
} from '@/components/first-screen/first-screen';
import {
  CURATED_MCP_SERVERS_PATH,
  MCP_CONNECTIONS_PATH,
} from '@/lib/first-screen/first-screen-paths';

export type CloudMcpPhase = 'loading' | 'ready' | 'error';

/** The account half of the Marketplace's MCP rows, read from the cloud. */
export interface CloudMcpCatalog {
  /** `error` when either read failed; whatever did load is still served. */
  phase: CloudMcpPhase;
  curatedServers: CuratedMcpServerEntry[];
  connections: AccountMcpConnection[];
  connectionRead?: number | null;
  getConnectionReadStarted?: () => number;
  /** Guests have no account to hold connections. */
  canConnect: boolean;
  /** Re-reads catalog availability for a recommendation that disagrees. */
  refreshCuratedServers?: () => Promise<CuratedMcpServerEntry[] | null>;
  /** Re-reads the account's connections after a change from any surface. */
  refreshConnections: () => Promise<void>;
  retry: () => void;
}

const NO_SERVERS: CuratedMcpServerEntry[] = [];
const NO_CONNECTIONS: AccountMcpConnection[] = [];

/**
 * Runs independently of the paired desktop: the Marketplace lists the curated
 * catalog and the account's connections whether or not a desktop is paired.
 * `enabled` is the server-resolved account-connections flag; while it is off
 * nothing is fetched and the hook returns null.
 */
export function useCloudMcpCatalog({
  enabled,
  guest,
  scopeKey = 'account',
}: {
  enabled: boolean;
  guest: boolean;
  scopeKey?: string;
}): CloudMcpCatalog | null {
  // The catalog and connections as the server read them for the first
  // screen: what the server HTML and hydration render, and the first read.
  const firstScreen = useFirstScreen();
  const firstScreenRequest = useRef(firstScreen);
  const [initial] = useState(() => {
    const serversRead = firstScreen?.peek(CURATED_MCP_SERVERS_PATH);
    const rowsRead = guest
      ? undefined
      : firstScreen?.peek(MCP_CONNECTIONS_PATH);
    if (!enabled || serversRead === undefined) return null;
    if (!guest && rowsRead === undefined) return null;
    const servers = curatedMcpServersOf(serversRead.status, serversRead.body);
    const rows =
      rowsRead === undefined
        ? NO_CONNECTIONS
        : accountMcpConnectionsOf(rowsRead.status, rowsRead.body);
    return {
      servers,
      rows,
      complete: rowsRead?.status === 200 && rows !== null,
    };
  });
  const [catalogPhase, setCatalogPhase] = useState<CloudMcpPhase>(
    initial === null ? 'loading' : initial.servers === null ? 'error' : 'ready',
  );
  const [accountPhase, setAccountPhase] = useState<CloudMcpPhase>(
    initial === null ? 'loading' : initial.rows === null ? 'error' : 'ready',
  );
  const [curatedServers, setCuratedServers] = useState(
    initial?.servers ?? NO_SERVERS,
  );
  const owner = useMemo(
    () => ({ scopeKey, enabled, guest }),
    [scopeKey, enabled, guest],
  );
  const [accountRead, setAccountRead] = useState<{
    owner: typeof owner;
    rows: AccountMcpConnection[];
    completeRead: number | null;
  }>(() => ({
    owner,
    rows: initial?.rows ?? NO_CONNECTIONS,
    completeRead: initial?.complete ? 0 : null,
  }));
  const [attempt, setAttempt] = useState(0);
  const [readScope, setReadScope] = useState(scopeKey);
  const ownerRef = useRef<typeof owner | null>(owner);
  const catalogReads = useRef(0);
  const connectionsRead = useRef(0);
  const getConnectionReadStarted = useCallback(
    () => connectionsRead.current,
    [],
  );

  useLayoutEffect(() => {
    ownerRef.current = owner;
    return () => {
      ownerRef.current = null;
    };
  }, [owner]);

  useEffect(() => {
    if (!enabled) return undefined;
    const scope = firstScreenRequest.current;
    firstScreenRequest.current = null;
    // The first screen already answered the mount-time read.
    if (initial !== null && scope !== null) return undefined;
    const controller = new AbortController();
    const catalogRead = ++catalogReads.current;
    const read = ++connectionsRead.current;
    // A first request the first screen's reads, still on their way, answer.
    void Promise.all([
      fetchCloudCuratedMcpServers({
        signal: controller.signal,
        firstScreen: takeFirstScreen(scope, CURATED_MCP_SERVERS_PATH),
      }),
      guest
        ? Promise.resolve({ rows: NO_CONNECTIONS, complete: false })
        : fetchAccountMcpConnectionRead({
            signal: controller.signal,
            firstScreen: takeFirstScreen(scope, MCP_CONNECTIONS_PATH),
          }),
    ]).then(([servers, { rows, complete }]) => {
      if (controller.signal.aborted || ownerRef.current !== owner) return;
      if (catalogRead === catalogReads.current) {
        if (servers !== null) setCuratedServers(servers);
        setCatalogPhase(servers === null ? 'error' : 'ready');
      }
      // A refresh that started after this read owns the connection list.
      if (
        read === connectionsRead.current &&
        (rows !== null || readScope !== scopeKey)
      ) {
        setAccountRead({
          owner,
          rows: rows ?? NO_CONNECTIONS,
          completeRead: complete ? read : null,
        });
      }
      setReadScope(scopeKey);
      setAccountPhase(rows === null ? 'error' : 'ready');
    });
    return () => controller.abort();
    // `initial` is fixed for the hook's lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt, enabled, guest, scopeKey, owner]);

  const refreshConnections = useCallback(async (): Promise<void> => {
    if (!enabled || guest || ownerRef.current !== owner) return;
    const read = ++connectionsRead.current;
    const { rows, complete } = await fetchAccountMcpConnectionRead();
    if (
      rows !== null &&
      read === connectionsRead.current &&
      ownerRef.current === owner
    ) {
      setAccountRead({ owner, rows, completeRead: complete ? read : null });
    }
  }, [enabled, guest, owner]);

  const refreshCuratedServers = useCallback(async (): Promise<
    CuratedMcpServerEntry[] | null
  > => {
    if (ownerRef.current !== owner) return null;
    const catalogRead = ++catalogReads.current;
    const servers = await fetchCloudCuratedMcpServers();
    if (ownerRef.current !== owner || catalogRead !== catalogReads.current)
      return null;
    if (servers !== null) {
      setCuratedServers(servers);
      setCatalogPhase('ready');
    } else {
      setCatalogPhase((current) => (current === 'loading' ? 'error' : current));
    }
    return servers;
  }, [owner]);

  const retry = useCallback((): void => {
    setCatalogPhase('loading');
    setAccountPhase('loading');
    setAttempt((value) => value + 1);
  }, []);

  const phase: CloudMcpPhase =
    catalogPhase === 'loading' || accountPhase === 'loading'
      ? 'loading'
      : catalogPhase === 'error' || accountPhase === 'error'
        ? 'error'
        : 'ready';
  return useMemo(
    () =>
      enabled
        ? {
            phase: readScope === scopeKey ? phase : 'loading',
            curatedServers,
            connections:
              accountRead.owner === owner ? accountRead.rows : NO_CONNECTIONS,
            connectionRead:
              accountRead.owner === owner ? accountRead.completeRead : null,
            getConnectionReadStarted,
            canConnect: !guest,
            refreshCuratedServers,
            refreshConnections,
            retry,
          }
        : null,
    [
      readScope,
      scopeKey,
      accountRead,
      owner,
      getConnectionReadStarted,
      curatedServers,
      enabled,
      guest,
      phase,
      refreshCuratedServers,
      refreshConnections,
      retry,
    ],
  );
}

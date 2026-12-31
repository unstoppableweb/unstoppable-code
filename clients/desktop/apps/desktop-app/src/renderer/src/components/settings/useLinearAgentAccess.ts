import { useEffect, useMemo, useRef, useState } from 'react';
import type { DetectedMcpServerInfo } from '@canopy/execution-engine/types/mcp-servers';
import { useDesktopInstalledItemStatuses } from '@/hooks/useDesktopInstalledItemStatuses';
import {
  linearAgentAccess,
  linearReadKey,
  linearServerSelections,
  type LinearAgentAccess,
} from './linear-agent-access';

/**
 * Linear's agent access on this computer. Reads the saved Linear servers and
 * the installed Linear plugins, resolves them with their cached sign-in state
 * (no server is contacted), and reads again when the installed items or an
 * MCP sign-in change. It reads again only when the snapshot's MCP servers
 * or Linear plugins change (`linearReadKey`), not on every refresh.
 */
export function useLinearAgentAccess(): LinearAgentAccess {
  const snapshot = useDesktopInstalledItemStatuses().state;
  const readKey = useMemo(() => linearReadKey(snapshot), [snapshot]);
  // The snapshot the key was taken from, read when the key changes (as
  // useMcpServerStatuses reads its servers).
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const [servers, setServers] = useState<
    readonly DetectedMcpServerInfo[] | null
  >(null);
  const [authRevision, setAuthRevision] = useState(0);

  useEffect(
    () =>
      window.mcpServers.onAuthChanged?.(() => {
        setAuthRevision((revision) => revision + 1);
      }),
    [],
  );

  useEffect(() => {
    // A scope switch reloads the snapshot: drop the last scope's servers so
    // the row shows its neutral line, not their state.
    const current = snapshotRef.current;
    if (current.kind === 'loading') {
      setServers(null);
      return;
    }
    let cancelled = false;
    const read = async (): Promise<readonly DetectedMcpServerInfo[]> => {
      const index = await window.mcpServers.loadIndex();
      const selections = linearServerSelections(index.servers, current);
      if (
        selections.pluginRefs.length === 0 &&
        (selections.mcpServerRefs ?? []).length === 0
      )
        return [];
      return (await window.mcpServers.listDetected({ selections })).servers;
    };
    read().then(
      (next) => {
        if (!cancelled) setServers(next);
      },
      () => {
        // A row whose state couldn't be read shows its neutral line and no
        // dot, rather than a state that may be stale.
        if (!cancelled) setServers(null);
      },
    );
    return (): void => {
      cancelled = true;
    };
  }, [readKey, authRevision]);

  return linearAgentAccess(servers, snapshot);
}

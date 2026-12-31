import { useEffect, useMemo, useRef, useState } from 'react';
import type { DetectedMcpServerInfo } from '@canopy/execution-engine/types/mcp-servers';
import { useDesktopInstalledItemStatuses } from '@/hooks/useDesktopInstalledItemStatuses';
import {
  agentAccess,
  agentAccessReadKey,
  agentAccessSelections,
  type AgentAccess,
  type IssueTrackerMcpServer,
} from './issue-tracker-agent-access';

export function useIssueTrackerAgentAccess(
  mcp: IssueTrackerMcpServer,
): AgentAccess {
  const snapshot = useDesktopInstalledItemStatuses().state;
  const readKey = useMemo(
    () => agentAccessReadKey(mcp, snapshot),
    [mcp, snapshot],
  );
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
    const current = snapshotRef.current;
    if (current.kind === 'loading') {
      setServers(null);
      return;
    }
    let cancelled = false;
    const read = async (): Promise<readonly DetectedMcpServerInfo[]> => {
      const index = await window.mcpServers.loadIndex();
      const selections = agentAccessSelections(mcp, index.servers, current);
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
        if (!cancelled) setServers(null);
      },
    );
    return (): void => {
      cancelled = true;
    };
  }, [mcp, readKey, authRevision]);

  return agentAccess(mcp, servers, snapshot);
}

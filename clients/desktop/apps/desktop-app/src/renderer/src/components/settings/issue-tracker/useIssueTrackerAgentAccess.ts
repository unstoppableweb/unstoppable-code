import { useEffect, useMemo, useRef, useState } from 'react';
import type { DetectedMcpServerInfo } from '@canopy/execution-engine/types/mcp-servers';
import type { HarnessCompatibilityHarness } from '@canopy/protocol/plugins';
import { useDesktopInstalledItemStatuses } from '@/hooks/useDesktopInstalledItemStatuses';
import { useSetUpHarnesses } from '@/hooks/useSetUpHarnesses';
import {
  agentAccess,
  agentAccessReadKey,
  agentAccessSelections,
  pluginSupportedHarnesses,
  type AgentAccess,
  type IssueTrackerMcpServer,
} from './issue-tracker-agent-access';

type PluginSupport = ReadonlyMap<
  string,
  readonly HarnessCompatibilityHarness[]
>;

interface AgentAccessRead {
  readonly servers: readonly DetectedMcpServerInfo[];
  readonly pluginSupport: PluginSupport;
}

function pluginKey(
  marketplaceId: string | undefined,
  pluginName: string | undefined,
): string {
  return JSON.stringify([marketplaceId, pluginName?.toLowerCase()]);
}

async function readPluginSupport(
  servers: readonly DetectedMcpServerInfo[],
): Promise<PluginSupport> {
  if (!servers.some((server) => server.source === 'plugin')) return new Map();
  const cache = await window.plugins.loadMarketplacesCacheOnly();
  if (!cache.success || !cache.data) return new Map();
  return new Map(
    cache.data.marketplaces.flatMap((marketplace) =>
      marketplace.plugins.map(
        (plugin): [string, readonly HarnessCompatibilityHarness[]] => [
          pluginKey(marketplace.id, plugin.name),
          pluginSupportedHarnesses(plugin),
        ],
      ),
    ),
  );
}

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
  const setUp = useSetUpHarnesses(true);
  const [found, setFound] = useState<AgentAccessRead | null>(null);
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
      setFound(null);
      return;
    }
    let cancelled = false;
    const read = async (): Promise<AgentAccessRead> => {
      const index = await window.mcpServers.loadIndex();
      const selections = agentAccessSelections(mcp, index.servers, current);
      if (
        selections.pluginRefs.length === 0 &&
        (selections.mcpServerRefs ?? []).length === 0
      )
        return { servers: [], pluginSupport: new Map() };
      const { servers } = await window.mcpServers.listDetected({ selections });
      return { servers, pluginSupport: await readPluginSupport(servers) };
    };
    read().then(
      (next) => {
        if (!cancelled) setFound(next);
      },
      () => {
        if (!cancelled) setFound(null);
      },
    );
    return (): void => {
      cancelled = true;
    };
  }, [mcp, readKey, authRevision]);

  return useMemo(
    () =>
      agentAccess(mcp, found?.servers ?? null, snapshot, {
        inUse: [...setUp.harnesses, ...setUp.pending],
        pluginSupport: (server) =>
          found?.pluginSupport.get(
            pluginKey(server.marketplaceId, server.pluginName),
          ) ?? null,
      }),
    [mcp, found, snapshot, setUp],
  );
}

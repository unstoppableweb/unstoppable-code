import { useCallback, useEffect, useState } from 'react';
import type { CuratedMcpServerEntry } from '@canopy/protocol/mcp-catalog';

interface UseCuratedMcpServersReturn {
  entries: CuratedMcpServerEntry[];
  loading: boolean;
  error: string | null;
  refresh: () => Promise<CuratedMcpServerEntry[]>;
  reload: () => Promise<CuratedMcpServerEntry[]>;
}

export function useCuratedMcpServers(
  options: { enabled?: boolean } = {},
): UseCuratedMcpServersReturn {
  const enabled = options.enabled ?? true;
  const [entries, setEntries] = useState<CuratedMcpServerEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (forceRefresh: boolean): Promise<CuratedMcpServerEntry[]> => {
      if (!enabled) {
        setLoading(false);
        return [];
      }
      setLoading(true);
      setError(null);
      try {
        const response = forceRefresh
          ? await window.mcpServers.refreshCurated()
          : await window.mcpServers.listCurated();
        const loaded = response?.servers ?? [];
        setEntries(loaded);
        return loaded;
      } catch (err) {
        setEntries([]);
        setError(err instanceof Error ? err.message : String(err));
        return [];
      } finally {
        setLoading(false);
        setLoaded(true);
      }
    },
    [enabled],
  );

  const refresh = useCallback(
    (): Promise<CuratedMcpServerEntry[]> => load(true),
    [load],
  );
  const reload = useCallback(
    (): Promise<CuratedMcpServerEntry[]> => load(false),
    [load],
  );

  useEffect(() => {
    void load(false);
  }, [load]);

  return {
    entries,
    loading: enabled && (loading || !loaded),
    error,
    refresh,
    reload,
  };
}

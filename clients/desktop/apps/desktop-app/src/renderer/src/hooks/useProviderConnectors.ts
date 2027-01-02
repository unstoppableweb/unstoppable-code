import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProviderConnectorListResult } from '@canopy/execution-engine/types/mcp-servers';

interface UseProviderConnectorsReturn {
  results: ProviderConnectorListResult[] | undefined;
  loading: boolean;
  error: string | null;
  refresh: () => void;
}

const FOCUS_REFRESH_MIN_INTERVAL_MS = 5_000;

const RESULT_CACHE_TTL_MS = 30_000;

let inFlightRead: Promise<ProviderConnectorListResult[]> | null = null;
let cachedResults: {
  at: number;
  results: ProviderConnectorListResult[];
} | null = null;

function cachedProviderConnectors(): {
  at: number;
  results: ProviderConnectorListResult[];
} | null {
  if (!cachedResults) return null;
  const age = Date.now() - cachedResults.at;
  if (age < 0 || age >= RESULT_CACHE_TTL_MS) return null;
  return cachedResults;
}

function readProviderConnectorsShared(): Promise<
  ProviderConnectorListResult[]
> {
  if (inFlightRead) return inFlightRead;
  const read: Promise<ProviderConnectorListResult[]> = window.mcpServers
    .listProviderConnectors()
    .then((results) => {
      if (inFlightRead === read) cachedResults = { at: Date.now(), results };
      return results;
    })
    .finally(() => {
      if (inFlightRead === read) inFlightRead = null;
    });
  inFlightRead = read;
  return read;
}

function invalidateProviderConnectorCache(): void {
  cachedResults = null;
}

export function useProviderConnectors(
  options: { enabled?: boolean } = {},
): UseProviderConnectorsReturn {
  const enabled = options.enabled ?? true;
  const [results, setResults] = useState<
    ProviderConnectorListResult[] | undefined
  >(undefined);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const refreshQueued = useRef(false);
  const lastReadAt = useRef(0);

  const read = useCallback(
    (options: { allowCache?: boolean } = {}): void => {
      if (!enabled) return;
      setError(null);
      const cached =
        options.allowCache === false ? null : cachedProviderConnectors();
      if (cached) {
        setResults(cached.results);
        setLoading(false);
        lastReadAt.current = cached.at;
        return;
      }
      if (inFlight.current) {
        if (options.allowCache === false) refreshQueued.current = true;
        return;
      }
      inFlight.current = true;
      setLoading(true);
      void readProviderConnectorsShared()
        .then(setResults)
        .catch((err: unknown) => {
          setError(
            err instanceof Error ? err.message : 'Could not read connectors.',
          );
          setResults((previous) =>
            previous && previous.length > 0
              ? previous
              : [
                  { provider: 'claude', connectors: [] },
                  { provider: 'codex', connectors: [] },
                ],
          );
        })
        .finally(() => {
          inFlight.current = false;
          lastReadAt.current = Date.now();
          setLoading(false);
          if (refreshQueued.current) {
            refreshQueued.current = false;
            read({ allowCache: false });
          }
        });
    },
    [enabled],
  );

  useEffect(() => {
    read();
  }, [read]);

  useEffect(() => {
    const handleFocus = (): void => {
      if (Date.now() - lastReadAt.current < FOCUS_REFRESH_MIN_INTERVAL_MS) {
        return;
      }
      read({ allowCache: false });
    };
    window.addEventListener('focus', handleFocus);
    return (): void => window.removeEventListener('focus', handleFocus);
  }, [read]);

  const refresh = useCallback((): void => {
    lastReadAt.current = 0;
    invalidateProviderConnectorCache();
    inFlightRead = null;
    read({ allowCache: false });
  }, [read]);

  return { results, loading, refresh, error };
}

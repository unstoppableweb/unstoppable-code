import { useCallback, useEffect, useRef, useState } from 'react';
import type { StartMcpOAuthLoginRequest } from '@canopy/execution-engine/types/mcp-servers';

/** An explicit marketplace connection. Passive status reads never start auth. */
export function useMarketplaceOAuth(): {
  start: (request: StartMcpOAuthLoginRequest) => Promise<void>;
  finish: (error?: string) => void;
  cancel: (error: string) => void;
  pending: boolean;
  waiting: boolean;
  error: string | null;
  clearError: () => void;
} {
  const [pending, setPending] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const clearError = useCallback((): void => setError(null), []);
  const generation = useRef(0);
  const cancelledThrough = useRef(0);
  const busy = useRef(false);
  const flowId = useRef<string | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(
    () => (): void => {
      generation.current += 1;
      clearTimeout(timer.current);
    },
    [],
  );
  const finish = useCallback((message?: string): void => {
    generation.current += 1;
    flowId.current = undefined;
    busy.current = false;
    clearTimeout(timer.current);
    setPending(false);
    setWaiting(false);
    setError(message ?? null);
  }, []);
  const cancel = useCallback(
    (message: string): void => {
      cancelledThrough.current = generation.current;
      const id = flowId.current;
      finish(message);
      if (id)
        void window.mcpServers.cancelOAuthLogin(id).catch(() => undefined);
    },
    [finish],
  );
  const start = useCallback(
    async (request: StartMcpOAuthLoginRequest): Promise<void> => {
      if (busy.current) return;
      busy.current = true;
      const run = ++generation.current;
      cancelledThrough.current = run - 1;
      setPending(true);
      setError(null);
      try {
        const response = await window.mcpServers.startOAuthLogin(request);
        if (generation.current !== run) {
          if (run <= cancelledThrough.current && response.flowId)
            await window.mcpServers.cancelOAuthLogin(response.flowId);
          return;
        }
        flowId.current = response.flowId;
        if (response.status === 'completed') {
          finish();
        } else {
          setWaiting(true);
          // The main-process attempt outlives this wait, so a timeout must
          // cancel it or a late callback could still save credentials.
          timer.current = setTimeout(
            () => cancel('Login did not finish. Connect again to retry.'),
            120_000,
          );
        }
      } catch (cause) {
        if (generation.current === run)
          finish(cause instanceof Error ? cause.message : String(cause));
      }
    },
    [cancel, finish],
  );
  return {
    start,
    finish,
    cancel,
    pending,
    waiting,
    error,
    clearError,
  };
}

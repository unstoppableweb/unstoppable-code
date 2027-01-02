import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  McpServerAuthStatus,
  StartMcpOAuthLoginResponse,
} from '@canopy/execution-engine/types/mcp-servers';

export const MCP_AUTH_RECOVERY_POLL_INTERVAL_MS = 2_000;

export const MCP_AUTH_RECOVERY_POLL_TIMEOUT_MS = 120_000;

export interface McpAuthRecoveryTarget {
  serverId: string;
  configId: string;
}

export type McpAuthRecoveryStatus =
  | 'idle'
  | 'starting'
  | 'awaiting-browser'
  | 'verifying'
  | 'connected'
  | 'failed';

export interface McpAuthRecoveryState {
  status: McpAuthRecoveryStatus;
  authorizationUrl: string | null;
  error: string | null;
  timedOut: boolean;
}

export interface UseMcpAuthRecoveryResult extends McpAuthRecoveryState {
  start: () => void;
  reset: () => void;
}

const IDLE_STATE: McpAuthRecoveryState = {
  status: 'idle',
  authorizationUrl: null,
  error: null,
  timedOut: false,
};

function isUsableAuthStatus(status: McpServerAuthStatus): boolean {
  return status === 'connected';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function probeMcpServerUsable(
  target: McpAuthRecoveryTarget,
): Promise<boolean> {
  try {
    await window.mcpServers.checkHealth(target.serverId, target.configId);
  } catch {}
  try {
    const entries = await window.mcpServers.listStatus();
    const entry = entries.find((item) => item.serverId === target.serverId);
    if (!entry) {
      return false;
    }
    const config = entry.configs.find(
      (item) => item.configId === target.configId,
    );
    if (!config) {
      return entry.connectionStatus === 'connected';
    }
    return isUsableAuthStatus(config.authStatus);
  } catch {
    return false;
  }
}

export function useMcpAuthRecovery(
  target: McpAuthRecoveryTarget | null,
): UseMcpAuthRecoveryResult {
  const [state, setState] = useState<McpAuthRecoveryState>(IDLE_STATE);
  const runIdRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const targetRef = useRef<McpAuthRecoveryTarget | null>(target);
  targetRef.current = target;

  const clearTimer = useCallback((): void => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect((): (() => void) => {
    return (): void => {
      runIdRef.current += 1;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const reset = useCallback((): void => {
    runIdRef.current += 1;
    clearTimer();
    setState(IDLE_STATE);
  }, [clearTimer]);

  useEffect((): void => {
    reset();
  }, [reset, target?.serverId, target?.configId]);

  useEffect(() => {
    const current = targetRef.current;
    if (!current) return;
    let cancelled = false;
    let version = 0;
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async (): Promise<void> => {
      const readVersion = ++version;
      const runId = runIdRef.current;
      try {
        const entries = await window.mcpServers.listStatus();
        if (cancelled || readVersion !== version || runId !== runIdRef.current)
          return;
        const config = entries
          .find((entry) => entry.serverId === current.serverId)
          ?.configs.find((entry) => entry.configId === current.configId);
        const expiresAt = config?.expiresAt
          ? Date.parse(config.expiresAt)
          : NaN;
        const connected =
          config?.authStatus === 'connected' &&
          (!Number.isFinite(expiresAt) || expiresAt > Date.now());
        clearTimeout(expiryTimer);
        if (connected && Number.isFinite(expiresAt)) {
          expiryTimer = setTimeout(
            () => {
              void refresh();
            },
            Math.min(2_147_483_647, Math.max(1, expiresAt - Date.now())),
          );
        }
        setState((previous) => {
          if (
            ['starting', 'awaiting-browser', 'verifying'].includes(
              previous.status,
            )
          )
            return previous;
          if (connected) return { ...IDLE_STATE, status: 'connected' };
          return previous.status === 'connected' ? IDLE_STATE : previous;
        });
      } catch {}
    };
    const onRefresh = (): void => {
      void refresh();
    };
    onRefresh();
    const unsubscribe = window.mcpServers?.onAuthChanged?.(onRefresh);
    window.addEventListener('focus', onRefresh);
    return (): void => {
      cancelled = true;
      clearTimeout(expiryTimer);
      unsubscribe?.();
      window.removeEventListener('focus', onRefresh);
    };
  }, [target?.serverId, target?.configId]);

  const start = useCallback((): void => {
    const current = targetRef.current;
    if (!current) {
      return;
    }
    runIdRef.current += 1;
    const runId = runIdRef.current;
    clearTimer();
    setState({
      status: 'starting',
      authorizationUrl: null,
      error: null,
      timedOut: false,
    });

    const isCurrent = (): boolean => runIdRef.current === runId;

    const pollUntilUsable = (deadline: number): void => {
      const tick = async (): Promise<void> => {
        if (!isCurrent()) return;
        const usable = await probeMcpServerUsable(current);
        if (!isCurrent()) return;
        if (usable) {
          setState({
            status: 'connected',
            authorizationUrl: null,
            error: null,
            timedOut: false,
          });
          return;
        }
        if (Date.now() >= deadline) {
          setState((previous) => ({
            status: 'failed',
            authorizationUrl: previous.authorizationUrl,
            error: null,
            timedOut: true,
          }));
          return;
        }
        timerRef.current = setTimeout((): void => {
          timerRef.current = null;
          void tick();
        }, MCP_AUTH_RECOVERY_POLL_INTERVAL_MS);
      };
      void tick();
    };

    void (async (): Promise<void> => {
      let response: StartMcpOAuthLoginResponse;
      try {
        response = await window.mcpServers.startOAuthLogin({
          serverId: current.serverId,
          configId: current.configId,
        });
      } catch (error) {
        if (!isCurrent()) return;
        setState({
          status: 'failed',
          authorizationUrl: null,
          error: errorMessage(error),
          timedOut: false,
        });
        return;
      }
      if (!isCurrent()) return;
      const started = response.status === 'started';
      setState({
        status: started ? 'awaiting-browser' : 'verifying',
        authorizationUrl: started ? (response.authorizationUrl ?? null) : null,
        error: null,
        timedOut: false,
      });
      pollUntilUsable(Date.now() + MCP_AUTH_RECOVERY_POLL_TIMEOUT_MS);
    })();
  }, [clearTimer]);

  return { ...state, start, reset };
}

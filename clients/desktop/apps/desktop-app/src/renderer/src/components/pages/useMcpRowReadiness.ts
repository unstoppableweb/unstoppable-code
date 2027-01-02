import { useCallback, useEffect, useMemo, useRef } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { DetectedMcpServerInfo } from '@canopy/execution-engine/types/mcp-servers';
import type {
  McpHttpAuthHandler,
  McpServerIndexEntry,
  McpServerStatusEntry,
} from '@canopy/execution-engine/types/mcp-servers';
import { useDetectedMcpServers } from '../../hooks/useDetectedMcpServers';
import type { UseDetectedMcpServersResult } from '../../hooks/useDetectedMcpServers';
import {
  mcpInventoryLacksTarget,
  mcpDeviceServerRevision,
  mcpRevisionStillSaved,
  mcpRowSelectionRefs,
  mcpServerRevisions,
  useMcpScopeGeneration,
  useMcpStatusSnapshot,
  type McpRowConnectReadiness,
  type McpRowReadiness,
} from './mcpDeviceTestTarget';

export interface UseMcpRowReadinessOptions {
  readonly servers: readonly McpServerIndexEntry[];
  readonly authDefault: McpHttpAuthHandler | null;
  readonly listStatus: () => Promise<McpServerStatusEntry[]>;
  readonly setBannerError: (message: string) => void;
}

export interface McpRowReadinessState {
  readonly statuses: McpServerStatusEntry[];
  readonly refreshStatuses: () => Promise<void>;
  readonly rowMcp: UseDetectedMcpServersResult;
  readonly readiness: McpRowReadiness;
  readonly connectReadiness: McpRowConnectReadiness;
  readonly readError: string | null;
  readonly latestReadiness: () => McpRowReadiness;
}

export function useMcpRowReadiness({
  servers,
  authDefault,
  listStatus,
  setBannerError,
}: UseMcpRowReadinessOptions): McpRowReadinessState {
  const scopeGeneration = useMcpScopeGeneration(authDefault);
  const {
    statuses,
    snapshot: statusSnapshot,
    refresh: refreshStatuses,
  } = useMcpStatusSnapshot(listStatus, servers, scopeGeneration);
  useEffect(
    () =>
      window.mcpServers?.onAuthChanged?.(() => {
        void (async (): Promise<void> => {
          try {
            await refreshStatuses();
          } catch (error) {
            reportClientAppError(error);
          }
        })();
      }),
    [refreshStatuses],
  );
  const selections = useMemo(
    () => ({
      collectionIds: [],
      skillRefs: [],
      pluginRefs: [],
      mcpServerRefs: mcpRowSelectionRefs(servers),
    }),
    [servers],
  );
  const revisions = useMemo(() => mcpServerRevisions(servers), [servers]);
  const attemptRevisionOf = useCallback(
    (server: DetectedMcpServerInfo): string | null =>
      mcpDeviceServerRevision(servers, server.serverId, server.configId),
    [servers],
  );
  const rowMcp = useDetectedMcpServers(selections, {
    ownerKey: 'customize-mcp-rows',
    cancelOnDispose: true,
    scope: scopeGeneration,
    revisions,
    revisionOf: attemptRevisionOf,
  });
  const refreshRowMcp = rowMcp.refresh;
  useEffect(() => {
    if (authDefault === null) return;
    void refreshRowMcp();
  }, [authDefault, refreshRowMcp]);
  const { signInFailure, loading, appliedScope, servers: inventory } = rowMcp;
  const forwardedFailure = useRef(0);
  useEffect(() => {
    if (!signInFailure || signInFailure.seq === forwardedFailure.current)
      return;
    forwardedFailure.current = signInFailure.seq;
    if (
      signInFailure.scope === scopeGeneration &&
      mcpRevisionStillSaved(signInFailure.revision, revisions)
    )
      setBannerError(signInFailure.message);
  }, [signInFailure, scopeGeneration, revisions, setBannerError]);
  const focusRetry = useRef({ servers, inventory, loading, appliedScope });
  focusRetry.current = { servers, inventory, loading, appliedScope };
  useEffect(() => {
    const onFocus = (): void => {
      const latest = focusRetry.current;
      if (
        latest.loading ||
        latest.appliedScope === null ||
        !mcpInventoryLacksTarget(latest.servers, latest.inventory)
      )
        return;
      void refreshRowMcp();
    };
    window.addEventListener('focus', onFocus);
    return (): void => window.removeEventListener('focus', onFocus);
  }, [refreshRowMcp]);
  const readiness = useMemo(
    (): McpRowReadiness => ({
      servers,
      authDefault,
      scopeGeneration,
      statusSnapshot,
    }),
    [servers, authDefault, scopeGeneration, statusSnapshot],
  );
  const connectReadiness = useMemo(
    (): McpRowConnectReadiness => ({
      ...readiness,
      inventoryAppliedScope: rowMcp.appliedScope,
      inventoryAppliedRevisions: rowMcp.appliedRevisions,
      inventoryServers: rowMcp.servers,
      inventoryPending: rowMcp.loading,
    }),
    [
      readiness,
      rowMcp.appliedScope,
      rowMcp.appliedRevisions,
      rowMcp.servers,
      rowMcp.loading,
    ],
  );
  const latestReadiness = useRef(readiness);
  latestReadiness.current = readiness;
  const readLatestReadiness = useCallback(
    (): McpRowReadiness => latestReadiness.current,
    [],
  );
  return {
    statuses,
    refreshStatuses,
    rowMcp,
    readiness,
    connectReadiness,
    readError: rowMcp.inventoryError,
    latestReadiness: readLatestReadiness,
  };
}

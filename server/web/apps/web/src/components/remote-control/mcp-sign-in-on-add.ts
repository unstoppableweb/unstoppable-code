'use client';

import { useCallback, useMemo } from 'react';
import {
  addedSelectedMcpServers,
  resolveSelectedMcpServers,
  selectedMcpServerKey,
  type RemoteControlChatTabPluginSelections,
  type SelectedMcpServer,
} from '@canopy/protocol/remote-control/shell';
import { claimMcpAutoStart } from '@/lib/remote-control/mcp-sign-in-page-state';
import type { AccountMcpBlockedPopupPlan } from './chat/AccountMcpConnection';
import {
  useCoworkMcpServers,
  type CoworkMcpSelections,
  type CoworkMcpServerItem,
} from './activity/use-cowork-mcp-servers';

export interface McpSignInOnAddPlan<T extends CoworkMcpServerItem> {
  readonly first: T | null;
  readonly silent: T[];
}

export function mcpSignInOnAddPlan<T extends CoworkMcpServerItem>(
  servers: readonly SelectedMcpServer[],
  items: readonly T[],
): McpSignInOnAddPlan<T> {
  const byKey = new Map(items.map((item) => [item.key, item]));
  let first: T | null = null;
  const silent: T[] = [];
  for (const server of servers) {
    const item = byKey.get(selectedMcpServerKey(server));
    if (item === undefined || item.target.connectionState === 'connected')
      continue;
    if (!item.canConnect || item.connectDisabled === true || item.turnedOff)
      continue;
    if (item.target.connectionRequiresAuth === false) silent.push(item);
    else first ??= item;
  }
  return { first, silent };
}

export type McpSignInProgress = 'idle' | 'connecting' | 'needs_details';

export interface McpSignInOnAdd {
  readonly onApplied: (
    next: RemoteControlChatTabPluginSelections,
    previous: RemoteControlChatTabPluginSelections | undefined,
  ) => void;
  readonly signIn: (selections: CoworkMcpSelections) => void;
  readonly progress: (
    selections: CoworkMcpSelections,
    draft: CoworkMcpSelections | undefined,
  ) => McpSignInProgress;
}

interface UseMcpSignInOnAddArgs {
  readonly enabled: boolean;
  readonly scope?: string;
  readonly workspaceId?: string;
  readonly blockedPopupReturn?: () => AccountMcpBlockedPopupPlan | null;
}

export function useMcpSignInOnAdd({
  enabled,
  scope,
  workspaceId,
  blockedPopupReturn,
}: UseMcpSignInOnAddArgs): McpSignInOnAdd {
  const model = useCoworkMcpServers({
    enabled,
    ...(scope === undefined ? {} : { scope }),
    ...(workspaceId === undefined ? {} : { workspaceId }),
    ...(blockedPopupReturn === undefined ? {} : { blockedPopupReturn }),
  });
  const { catalog, servers, connect, rowState } = model;
  const start = useCallback(
    (added: readonly SelectedMcpServer[]): void => {
      if (!enabled || added.length === 0) return;
      const plan = mcpSignInOnAddPlan(added, servers);
      if (plan.first !== null) connect(plan.first);
      for (const item of plan.silent) {
        claimMcpAutoStart(item.key);
        connect(item);
      }
    },
    [connect, enabled, servers],
  );
  const onApplied = useCallback(
    (
      next: RemoteControlChatTabPluginSelections,
      previous: RemoteControlChatTabPluginSelections | undefined,
    ): void => start(addedSelectedMcpServers(previous, next, catalog)),
    [catalog, start],
  );
  const signIn = useCallback(
    (selections: CoworkMcpSelections): void =>
      start(resolveSelectedMcpServers(selections, catalog)),
    [catalog, start],
  );
  const progress = useCallback(
    (
      selections: CoworkMcpSelections,
      draft: CoworkMcpSelections | undefined,
    ): McpSignInProgress => {
      const keys = new Set(
        resolveSelectedMcpServers(selections, catalog).map(
          selectedMcpServerKey,
        ),
      );
      const drafted = new Set(
        resolveSelectedMcpServers(draft, catalog).map(selectedMcpServerKey),
      );
      const rows = servers.flatMap((item) => {
        const row = keys.has(item.key) ? rowState(item) : undefined;
        return row === undefined ? [] : [{ key: item.key, row }];
      });
      if (rows.some(({ row }) => row.busy || row.pending)) return 'connecting';
      return rows.some(
        ({ key, row }) =>
          drafted.has(key) && (row.needsToken || row.needsClient),
      )
        ? 'needs_details'
        : 'idle';
    },
    [catalog, rowState, servers],
  );
  return useMemo(
    () => ({ onApplied, signIn, progress }),
    [onApplied, progress, signIn],
  );
}

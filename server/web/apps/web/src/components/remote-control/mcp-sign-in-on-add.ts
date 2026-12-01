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

/** What a click that attaches MCP servers starts. */
export interface McpSignInOnAddPlan<T extends CoworkMcpServerItem> {
  /** The first server that needs sign-in: its popup opens in the click. */
  readonly first: T | null;
  /** Servers that connect without signing in: enabled with no popup. */
  readonly silent: T[];
}

/**
 * Which of `servers` a click starts (REG-3030). A browser allows one popup
 * per gesture, so only the first server that needs sign-in and can start now
 * gets one; the rest stay listed with Connect on the strip or the Activity
 * rail. Servers that need no sign-in connect with no popup, and connected
 * servers, ones the user turned off, or ones the catalog cannot connect
 * (desktop only, no account metadata), are left alone.
 */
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
  /**
   * Starts sign-in for the servers `next` adds over `previous`, directly or
   * through a plugin. Call it synchronously from the click that saved the
   * selection (the Plugins picker's Save), so the popup keeps the gesture.
   */
  readonly onApplied: (
    next: RemoteControlChatTabPluginSelections,
    previous: RemoteControlChatTabPluginSelections | undefined,
  ) => void;
  /**
   * Starts sign-in for every server `selections` uses, whether or not the
   * draft had it already (a Getting started row's Set up).
   */
  readonly signIn: (selections: CoworkMcpSelections) => void;
  /**
   * Whether a sign-in `selections` uses is starting or waiting on the user,
   * or, for a server `draft` already has, waiting on an access token or the
   * user's OAuth app, which the strip or the Activity rail asks for.
   */
  readonly progress: (
    selections: CoworkMcpSelections,
    draft: CoworkMcpSelections | undefined,
  ) => McpSignInProgress;
}

interface UseMcpSignInOnAddArgs {
  /** Cloud projects with an editable selection; otherwise nothing starts. */
  readonly enabled: boolean;
  /** The composer picker's catalog scope. */
  readonly scope?: string;
  readonly workspaceId?: string;
  /** Where sign-in returns after a blocked popup (a saved New Task draft). */
  readonly blockedPopupReturn?: () => AccountMcpBlockedPopupPlan | null;
}

/**
 * Sign-in on add (REG-3030): the Plugins picker and Getting started start the
 * existing Connect flow for what they attach, from the same click. The rows
 * are the MCP Servers card's shared rows, so the pending authorization, the
 * access token and the OAuth app prompts show where the card shows them: the
 * New Task strip, or the chat's Activity rail.
 */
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
      // First, so its `window.open` is the gesture's one popup.
      if (plan.first !== null) connect(plan.first);
      // This click is their one start on this page: none repeats by itself.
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
      // A token or OAuth app the start asked for (REG-3028), for a server
      // the draft has, so its row is on screen with the prompt.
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

'use client';

/**
 * The web Portal's host for the shared Mod pane panel bridge
 * (`installClaudeModPanePanelSync`). A paired desktop's Claude chat opens a
 * Mod's panes as panels beside the chat, in the shared side group content
 * opened from chat uses, or in a new group to the chat's right, as desktop
 * places them. Layouts are keyed per Portal session
 * (`remoteControlPanelWorktreeKey`), and the focus rule reads what each chat's
 * Portal composer reports. The Portal mirrors the desktop's session, so it
 * only grants a pane's ask for the keyboard; the desktop refuses the rest.
 */
import { useContext, useEffect } from 'react';
import type { CanopyClient } from '@canopy/app-core';
import {
  ChatThreadVisibleContext,
  useCanopyClient,
  useCapabilities,
} from '@canopy/app-state';
import {
  installClaudeModPanePanelSync,
  type ClaudeModPanePanelHost,
  type ClaudeModPanePanelOpenResult,
  type ClaudeModPanePanelSeed,
  type ClaudeModSurfaceChat,
} from '@canopy/ui-app';
import {
  createChatSiblingGroupToRight,
  findPanelByInstanceKey,
  getPanelInstanceKey,
  pickReusableChatSiblingGroupId,
  rollbackCreatedChatSiblingGroup,
  usePanelLayoutStore,
} from '@canopy/ui-app/panel-layout-store';
import { captureWebAppError } from '@/lib/web-app-error';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';
import { remoteControlPanelWorktreeKey } from './panel-layout-persistence';
import { revealRemoteControlPanelLocation } from './remote-control-panel-activation';

function chatKey(chat: ClaudeModSurfaceChat): string {
  return [chat.projectId, chat.worktreeId, chat.chatId].join('\u0000');
}

/** Whether each mounted chat's composer holds something or runs a turn. */
const composerBusy = new Map<string, boolean>();

/**
 * Reports whether the person is busy in `chat`'s Portal composer: typed
 * text, a file reference, an attachment or a turn in flight. A chat whose
 * composer is not mounted, or is mounted behind another tab, counts as busy,
 * so a pane never takes the keyboard from the chat the person is in. Renders
 * nothing.
 */
export function RemoteControlModComposerBusy({
  chat,
  busy,
}: {
  readonly chat: ClaudeModSurfaceChat | null;
  readonly busy: boolean;
}): null {
  const visible = useContext(ChatThreadVisibleContext);
  useEffect(() => {
    if (chat === null) return undefined;
    const key = chatKey(chat);
    composerBusy.set(key, busy || !visible);
    return (): void => {
      composerBusy.delete(key);
    };
  }, [chat, busy, visible]);
  return null;
}

function composerIsIdle(chat: ClaudeModSurfaceChat): boolean {
  return (
    composerBusy.get(chatKey(chat)) === false &&
    document.querySelector('[role="dialog"][aria-modal="true"]') === null
  );
}

/** Opens, or reveals, a pane's tab beside its chat's panel. */
function openBesideChat(
  worktreeKey: string,
  chat: ClaudeModSurfaceChat,
  seed: ClaudeModPanePanelSeed,
): ClaudeModPanePanelOpenResult {
  const existing = findPanelByInstanceKey(
    worktreeKey,
    getPanelInstanceKey(seed),
  );
  if (existing !== null) {
    return {
      status: 'revealed',
      location: revealRemoteControlPanelLocation(existing),
    };
  }
  const store = usePanelLayoutStore.getState();
  if (store.layouts[worktreeKey] === undefined)
    return { status: 'unavailable' };
  const origin = findPanelByInstanceKey(
    worktreeKey,
    getPanelInstanceKey({ kind: 'chat', instance: { chatTabId: chat.chatId } }),
  );
  const layout = origin === null ? undefined : store.layouts[origin.layoutKey];
  if (origin === null || layout === undefined) return { status: 'failed' };
  // From its chat: placed beside the conversation, never over it.
  const reusableGroupId = pickReusableChatSiblingGroupId(
    layout,
    origin.groupId,
  );
  const created =
    reusableGroupId === null
      ? createChatSiblingGroupToRight(origin.layoutKey, origin.groupId)
      : null;
  const groupId = reusableGroupId ?? created?.groupId;
  if (groupId === undefined) return { status: 'failed' };
  if (reusableGroupId !== null) {
    store.ensureGroupExpanded(origin.layoutKey, groupId);
  }
  const panelId = store.addTab(origin.layoutKey, groupId, seed.kind, {
    panelId: seed.panelId,
    title: seed.title,
    instance: seed.instance,
  });
  if (panelId === null) {
    if (created) rollbackCreatedChatSiblingGroup(origin.layoutKey, created);
    return { status: 'failed' };
  }
  return {
    status: 'placed',
    location: revealRemoteControlPanelLocation({
      layoutKey: origin.layoutKey,
      groupId,
      panelId,
    }),
  };
}

function remoteControlModPaneHost(
  client: CanopyClient,
  sessionId: string,
): ClaudeModPanePanelHost {
  const layoutKeyFor = (chat: ClaudeModSurfaceChat): string =>
    remoteControlPanelWorktreeKey({
      sessionId,
      workspaceLocalId: chat.projectId,
      worktreeLocalId: chat.worktreeId,
    });
  const prefix = `${sessionId}:`;
  return {
    client,
    layoutKeyFor,
    chatFor: (ownerKey, chatId) => {
      // Another session's layouts stay as they are.
      if (!ownerKey.startsWith(prefix)) return null;
      const scope = ownerKey.slice(prefix.length);
      const separator = scope.indexOf('/');
      if (separator === -1) return null;
      const projectId = scope.slice(0, separator);
      // Cloud chats draw no Mod surface.
      return isCloudLocalId(projectId)
        ? null
        : {
            projectId,
            worktreeId: scope.slice(separator + 1),
            chatId,
          };
    },
    openPanel: (chat, seed) =>
      Promise.resolve(openBesideChat(layoutKeyFor(chat), chat, seed)),
    composerIsIdle,
    settlesFocusRequests: false,
    reportError: (error) => {
      captureWebAppError(error);
    },
  };
}

/**
 * Keeps a Portal session's Mod pane panels in step with its chats' Mod
 * rosters while the paired desktop relays the surface. Mounted by the shell
 * for the session's life, so a roster that changes while no panel grid is
 * shown (New Task, a workspace page) still opens and closes its panels.
 */
export function useRemoteControlModPanePanelSync(sessionId: string): void {
  const client = useCanopyClient();
  const enabled = useCapabilities().claudeModSurface === true;
  useEffect(
    () =>
      enabled
        ? installClaudeModPanePanelSync(
            remoteControlModPaneHost(client, sessionId),
          )
        : undefined,
    [client, enabled, sessionId],
  );
}

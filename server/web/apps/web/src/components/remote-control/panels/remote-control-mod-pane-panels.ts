'use client';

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

const composerBusy = new Map<string, boolean>();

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
      if (!ownerKey.startsWith(prefix)) return null;
      const scope = ownerKey.slice(prefix.length);
      const separator = scope.indexOf('/');
      if (separator === -1) return null;
      const projectId = scope.slice(0, separator);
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

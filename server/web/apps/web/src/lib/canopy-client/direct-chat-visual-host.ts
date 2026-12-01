'use client';

import { useMemo } from 'react';
import type { CanopyClient } from '@canopy/app-core';
import { readVisualRanges, type ChatVisualHost } from '@canopy/ui-app';
import {
  CHAT_VISUAL_FRAME_PATH,
  isAllowedChatVisualLink,
} from './chat-visual-links';
import { isCloudLocalId as isCloudId } from '@/lib/canopy-client/workspaces-canopy-client';

/**
 * The chat whose visuals a host reads: the pair its history uses. It names a
 * live chat only: no web history read passes an archive scope, so the reads
 * send none, and the archived chats that would need one get no host.
 */
export interface DirectChatVisualScope {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

function decodeBase64(data: string): Uint8Array {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1)
    bytes[index] = binary.charCodeAt(index);
  return bytes;
}

/**
 * Reads one chat's visuals from a directly controlled computer
 * (`chat.readVisual`, CAN-7432), a byte range at a time through the shared
 * reader, which verifies every range against the reference. The frame loads
 * from {@link CHAT_VISUAL_FRAME_PATH}: the page's own policy would block an
 * inline frame's scripts. Visuals open in the dialog; the web has no Chat
 * visuals panel publishing for a direct chat.
 */
export function createDirectChatVisualHost(
  client: Pick<CanopyClient, 'query'>,
  scope: DirectChatVisualScope,
): ChatVisualHost {
  return {
    frameUrl: CHAT_VISUAL_FRAME_PATH,
    read: (owner, signal) =>
      readVisualRanges(
        async (offset, limit, readSignal) => {
          readSignal.throwIfAborted();
          const response = await client.query('chat.readVisual', {
            projectId: scope.projectId,
            worktreeId: scope.worktreeId,
            chatId: scope.chatId,
            messageId: owner.messageId,
            toolUseId: owner.toolUseId,
            reference: owner.reference,
            offset,
            limit,
          });
          readSignal.throwIfAborted();
          const bytes = decodeBase64(response.data);
          if (bytes.byteLength !== response.length)
            throw new Error('Visual content changed while loading.');
          return {
            bytes,
            offset: response.offset,
            length: response.length,
            byteLength: response.byteLength,
            sha256: response.sha256,
          };
        },
        owner.reference,
        signal,
      ),
    openLink: (url) => {
      if (
        typeof window === 'undefined' ||
        !isAllowedChatVisualLink(url, window.location.href)
      )
        return;
      window.open(url, '_blank', 'noopener,noreferrer');
    },
  };
}

/**
 * The host for one chat, or null when `enabled` is false or any id is
 * missing or a cloud id. Kept per client and scope, not per session epoch,
 * so a reconnect does not refetch every loaded visual.
 */
export function useDirectChatVisualHost(
  client: Pick<CanopyClient, 'query'>,
  enabled: boolean,
  projectId: string | undefined,
  worktreeId: string | undefined,
  chatId: string | undefined,
): ChatVisualHost | null {
  return useMemo(
    () =>
      enabled &&
      projectId &&
      worktreeId &&
      chatId &&
      !isCloudId(projectId) &&
      !isCloudId(chatId)
        ? createDirectChatVisualHost(client, { projectId, worktreeId, chatId })
        : null,
    [client, enabled, projectId, worktreeId, chatId],
  );
}

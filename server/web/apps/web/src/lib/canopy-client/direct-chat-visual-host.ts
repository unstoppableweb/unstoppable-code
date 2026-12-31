'use client';

import { useMemo } from 'react';
import type { CanopyClient } from '@canopy/app-core';
import { readVisualRanges, type ChatVisualHost } from '@canopy/ui-app';
import {
  CHAT_VISUAL_FRAME_PATH,
  isAllowedChatVisualLink,
} from './chat-visual-links';
import { isCloudLocalId as isCloudId } from '@/lib/canopy-client/workspaces-canopy-client';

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

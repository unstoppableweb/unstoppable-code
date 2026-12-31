'use client';

import { useContext, useEffect, useSyncExternalStore } from 'react';
import {
  useWebCoreReadKey,
  WebCoreCloudChatsContext,
} from '@/components/chat/web-core-cloud-chat-thread';
import { useGuestGate } from '@/components/guest-gate';
import { isCloudLocalId } from '@/lib/canopy-client/workspaces-canopy-client';
import {
  CloudAttachmentRequestError,
  listCloudAttachmentRows,
} from '@/lib/cloud-client/cloud-attachments';
import { cloudExternalIdOf } from '@/lib/cloud-client/cloud-snapshot';

const fileCountByChat = new Map<string, number>();
const inFlightChats = new Map<string, number | 'refused' | null>();
const listeners = new Set<() => void>();

export function publishCloudAttachmentFileCount(
  chatId: string,
  count: number,
): void {
  if (fileCountByChat.get(chatId) === count) return;
  fileCountByChat.set(chatId, count);
  for (const listener of listeners) listener();
}

export function resetCloudAttachmentFileCounts(): void {
  fileCountByChat.clear();
  inFlightChats.clear();
  for (const listener of listeners) listener();
}

function subscribeCloudAttachmentFileCounts(listener: () => void): () => void {
  listeners.add(listener);
  return (): void => {
    listeners.delete(listener);
  };
}

export function isSettledEmptyAttachmentFailure(error: unknown): boolean {
  if (!(error instanceof CloudAttachmentRequestError)) return false;
  return error.status === 403 || error.status === 404 || error.status === 410;
}

function resolvedOf(externalChatId: string | undefined): boolean {
  if (externalChatId === undefined) return true;
  return fileCountByChat.has(externalChatId);
}

function fileCountOf(externalChatId: string | undefined): number {
  return externalChatId === undefined
    ? 0
    : (fileCountByChat.get(externalChatId) ?? 0);
}

export function useCloudAttachmentCountSubtitle(
  chatId: string | undefined,
): string | undefined {
  const externalChatId =
    chatId !== undefined && isCloudLocalId(chatId)
      ? cloudExternalIdOf(chatId)
      : undefined;
  const count = useSyncExternalStore(
    subscribeCloudAttachmentFileCounts,
    () => fileCountOf(externalChatId),
    () => 0,
  );
  if (count <= 0) return undefined;
  return `${String(count)} file${count === 1 ? '' : 's'}`;
}

export function useCloudAttachmentsResolved(
  chatId: string | undefined,
): boolean {
  const externalChatId =
    chatId !== undefined && isCloudLocalId(chatId)
      ? cloudExternalIdOf(chatId)
      : undefined;
  return useSyncExternalStore(
    subscribeCloudAttachmentFileCounts,
    () => resolvedOf(externalChatId),
    () => externalChatId === undefined,
  );
}

export function useEnsureCloudAttachmentCount(
  chatId: string | undefined,
  enabled: boolean,
): void {
  const externalChatId =
    chatId !== undefined && isCloudLocalId(chatId)
      ? cloudExternalIdOf(chatId)
      : undefined;
  const { isGuest } = useGuestGate();
  const webCore = useContext(WebCoreCloudChatsContext)?.connection ?? null;
  const webCoreReadKey = useWebCoreReadKey(webCore);
  useEffect(() => {
    if (!enabled || externalChatId === undefined) return;
    if (fileCountByChat.has(externalChatId)) return;
    if (isGuest) {
      publishCloudAttachmentFileCount(externalChatId, 0);
      return;
    }
    const readKey = webCoreReadKey;
    if (
      inFlightChats.has(externalChatId) &&
      inFlightChats.get(externalChatId) === readKey
    )
      return;
    inFlightChats.set(externalChatId, readKey);
    const current = (): boolean =>
      inFlightChats.has(externalChatId) &&
      inFlightChats.get(externalChatId) === readKey;
    void listCloudAttachmentRows({ chatId: externalChatId, webCore })
      .then(
        (rows) => {
          if (current())
            publishCloudAttachmentFileCount(externalChatId, rows.length);
        },
        (error: unknown) => {
          if (!current()) return;
          if (!isSettledEmptyAttachmentFailure(error)) {
            return;
          }
          publishCloudAttachmentFileCount(externalChatId, 0);
        },
      )
      .finally(() => {
        if (current()) inFlightChats.delete(externalChatId);
      });
  }, [enabled, externalChatId, isGuest, webCore, webCoreReadKey]);
}

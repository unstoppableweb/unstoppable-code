import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type {
  CoreChatAttachmentPreviewReadParams,
  CoreChatAttachmentPreviewReadResult,
} from '@canopy/protocol/canopy-core';
import {
  RemoteControlAttachmentPreviewRequestSchema,
  attachmentPreviewFailure,
  type RemoteControlAttachmentPreviewReply,
} from '@canopy/protocol/remote-control/attachment-preview';
import { logMainProcessError } from '../lib/main-process-logging';

export const CHAT_ATTACHMENT_PREVIEW_READS_PER_PEER = 2;
const readsByPeer = new Map<string, number>();

function acquirePeerRead(peer: string): (() => void) | undefined {
  const current = readsByPeer.get(peer) ?? 0;
  if (current >= CHAT_ATTACHMENT_PREVIEW_READS_PER_PEER) return undefined;
  readsByPeer.set(peer, current + 1);
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    const remaining = (readsByPeer.get(peer) ?? 1) - 1;
    if (remaining <= 0) readsByPeer.delete(peer);
    else readsByPeer.set(peer, remaining);
  };
}

export interface ChatAttachmentPreviewBridge {
  readonly peer: string;
  readonly stillAllowed: () => boolean;
}

export interface ChatAttachmentPreviewSession {
  readonly bridge: ChatAttachmentPreviewBridge | null;
  readonly signal: AbortSignal;
}

export async function serveChatAttachmentPreview(
  value: unknown,
  read: (
    params: CoreChatAttachmentPreviewReadParams,
    signal: AbortSignal,
  ) => Promise<CoreChatAttachmentPreviewReadResult>,
  session: ChatAttachmentPreviewSession,
): Promise<RemoteControlAttachmentPreviewReply> {
  const { bridge } = session;
  if (bridge === null) return { ok: false, reason: 'refused' };
  const paired = (): boolean | undefined => {
    try {
      return bridge.stillAllowed();
    } catch {
      return undefined;
    }
  };
  const authority = paired();
  if (authority === undefined) return { ok: false, reason: 'refused' };
  const parsed = RemoteControlAttachmentPreviewRequestSchema.safeParse(value);
  if (!parsed.success) return { ok: false, reason: 'invalid-request' };
  const request = parsed.data;
  const allowed = (): boolean => !session.signal.aborted && paired() === true;
  if (!authority || !allowed()) return { ok: false, reason: 'unavailable' };
  const release = acquirePeerRead(bridge.peer);
  if (release === undefined) return { ok: false, reason: 'unavailable' };
  const controller = new AbortController();
  const cancel = (): void => controller.abort();
  session.signal.addEventListener('abort', cancel, { once: true });
  try {
    const result = await read(
      {
        scope: {
          workspaceId: request.projectId,
          worktreeId: request.worktreeId,
          chatId: request.chatId,
        },
        messageId: request.messageId,
        path: request.path,
      },
      controller.signal,
    );
    if (!allowed()) return { ok: false, reason: 'unavailable' };
    return {
      ok: true,
      mediaType: result.mediaType,
      data: result.data,
      byteLength: result.byteLength,
    };
  } catch (error) {
    if (error instanceof CanopyOperationError)
      return { ok: false, reason: attachmentPreviewFailure(error.payload) };
    try {
      logMainProcessError(
        '[chat-state] core.chat.attachmentPreview.read failed',
        error instanceof Error ? error.name : typeof error,
      );
    } catch {}
    return { ok: false, reason: 'unavailable' };
  } finally {
    session.signal.removeEventListener('abort', cancel);
    release();
  }
}

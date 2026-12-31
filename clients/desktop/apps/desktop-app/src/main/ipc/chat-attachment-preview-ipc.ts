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

/**
 * Reads in flight per controller: a phone that asks for many pictures at
 * once is answered unavailable for the rest instead of making this computer
 * hold every one of them.
 */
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

/**
 * The tracked Remote Control bridge a request came through. Only a bridge
 * this computer opened for a paired controller has one; the local renderer
 * and any other window have none.
 */
export interface ChatAttachmentPreviewBridge {
  /** The paired controller behind the bridge; limits its reads. */
  readonly peer: string;
  /**
   * The bridge's live pairing guard: false once its pairing is revoked or the
   * bridge is gone. Checked before the read and before the reply; a false
   * answer cancels the read and no picture is returned.
   */
  readonly stillAllowed: () => boolean;
}

export interface ChatAttachmentPreviewSession {
  /**
   * The tracked bridge, or `null` when the sender is not one: then the
   * request is refused before it is parsed, counted or looked up.
   */
  readonly bridge: ChatAttachmentPreviewBridge | null;
  /** Aborts when the session ends; the read stops at its next step. */
  readonly signal: AbortSignal;
}

/**
 * Serves one `chat:read-attachment-preview` request (PM 262): a compatibility
 * projection over `core.chat.attachmentPreview.read` for Remote Control
 * controllers only. A sender without a tracked bridge, or whose pairing
 * guard cannot answer, is refused before any lookup or file work. Every
 * request completes with a typed reply; no error message, cause or host path
 * crosses the wire.
 */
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
  // Indeterminate pairing authority is refused, never assumed.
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
    // A pairing revoked while the file was read never receives it.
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
      // The error's name only: its message or cause may carry a host path.
      logMainProcessError(
        '[chat-state] core.chat.attachmentPreview.read failed',
        error instanceof Error ? error.name : typeof error,
      );
    } catch {
      // The reply does not depend on diagnostics.
    }
    return { ok: false, reason: 'unavailable' };
  } finally {
    session.signal.removeEventListener('abort', cancel);
    release();
  }
}

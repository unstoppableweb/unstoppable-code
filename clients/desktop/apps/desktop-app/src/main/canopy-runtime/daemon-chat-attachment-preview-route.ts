import type { CanopyHandlerContext } from '@canopy/core-runtime';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import {
  acquireAttachmentPreviewRead,
  sniffAttachmentPreviewMediaType as sniffPreviewMediaType,
} from '@canopy/core-runtime/node/chat/attachment-preview';
import {
  CORE_CHAT_ATTACHMENT_PREVIEW_MAX_BYTES,
  type CanopyQueryHandler,
} from '@canopy/protocol/canopy-core';
import type { ElectronDaemonClient } from './electron-daemon-host';
import { openDaemonChatSession } from './daemon-chat-session';
import { remoteBridgeOfCaller } from './desktop-ipc-caller';
import { isDaemonRoutableCaller } from './daemon-routable-caller';
import {
  onDaemonSession,
  readChatOnDaemon,
  resolveChatStateReadRoute,
  type ChatScopeGuard,
  type DaemonChatRead,
} from './daemon-chat-route';

/*
 * CAN-9199 (Ruling 16:09 Dec 13, P2): `core.chat.attachmentPreview.read`
 * where the agent host route says. Under `daemon` the daemon reads the
 * record, folder and bytes (`core.chat.attachmentPreview.bytes`) and main
 * screens them; sealed workflow scopes stay with main's owner-checked store.
 */

/** Screens a picture for stored secrets, as `file:read-content` does. */
export type ChatAttachmentPreviewScreen = (
  bytes: Uint8Array,
  paths: readonly string[],
) => Promise<'shown' | 'hidden' | 'unavailable'>;

export interface ChatAttachmentPreviewRoute {
  readonly route?: () => AgentHostRoute;
  /** The daemon's unscreened read; tests inject one. */
  readonly daemon?: DaemonChatRead<'core.chat.attachmentPreview.bytes'>;
}

/** Electron main's own session for attachment previews: reads only. */
const previewSession = (): Promise<ElectronDaemonClient> =>
  openDaemonChatSession('electron-main:chat-attachment-preview', [
    'core.chat.read',
  ]);

function previewRefusal(
  kind: 'failed_precondition' | 'unavailable' | 'cancelled',
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    ...(kind === 'failed_precondition' && {
      code: 'core.chat.attachmentPreview.read.refused',
    }),
    message:
      kind === 'failed_precondition'
        ? 'The attachment file cannot be read.'
        : kind === 'unavailable'
          ? 'Chat state is unavailable for this attachment read.'
          : 'The attachment read was cancelled.',
    retry: { kind: 'never' },
  });
}

/**
 * `core.chat.attachmentPreview.read` where the agent host route says
 * (CAN-9199, P2). Under `daemon` the daemon reads the record, the folder and
 * the bytes (`core.chat.attachmentPreview.bytes`, proven peer only) and main
 * screens them for stored secrets before it answers: a picture holding one
 * is refused, one that cannot be screened is unavailable. Only a Remote
 * Control bridge caller is served, as in process; its pairing checks stay in
 * the IPC projection. The daemon refuses workflow, Bot and Cowork scopes.
 */
export function routeChatAttachmentPreviewQuery(
  inProcess: CanopyQueryHandler<
    'core.chat.attachmentPreview.read',
    CanopyHandlerContext
  >,
  guard: ChatScopeGuard,
  screen: ChatAttachmentPreviewScreen,
  options: ChatAttachmentPreviewRoute = {},
  /**
   * Scopes whose attachments stay in Electron main's own store (sealed
   * Workflow Assistant chats): their owner-checked in-process read answers
   * main's local windows and relay surfaces, under either route.
   */
  mainOwnedScope?: (scope: {
    readonly workspaceId: string;
    readonly worktreeId: string;
  }) => boolean,
): CanopyQueryHandler<
  'core.chat.attachmentPreview.read',
  CanopyHandlerContext
> {
  const route = resolveChatStateReadRoute(options);
  const read =
    options.daemon ??
    onDaemonSession('core.chat.attachmentPreview.bytes', previewSession);
  return async (params, context) => {
    if (route() !== 'daemon') return inProcess(params, context);
    if (mainOwnedScope?.(params.scope)) {
      // Never Remote Control, a remote device or a paired window.
      if (!isDaemonRoutableCaller(context.caller))
        throw previewRefusal('failed_precondition');
      return inProcess(params, context);
    }
    if (remoteBridgeOfCaller(context.caller)?.bridgeId == null)
      throw previewRefusal('failed_precondition');
    // The same four slots as the in-process read (and so the workflow
    // branch above): one limit across every preview this process serves,
    // held through the daemon read and the screen.
    const release = acquireAttachmentPreviewRead();
    if (release === undefined)
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'Too many attachment previews are being read.',
        retry: { kind: 'same_request' },
      });
    try {
      const result = await readChatOnDaemon(
        guard,
        'core.chat.attachmentPreview.bytes',
        params,
        context,
        read,
      );
      // The answer is built from the bytes main checked, not the reply's
      // own type and length.
      const bytes = Buffer.from(result.data, 'base64');
      const mediaType = sniffPreviewMediaType(bytes);
      if (
        mediaType === null ||
        bytes.byteLength === 0 ||
        bytes.byteLength > CORE_CHAT_ATTACHMENT_PREVIEW_MAX_BYTES
      )
        throw previewRefusal('failed_precondition');
      const screened = await screen(bytes, [params.path]);
      if (screened === 'hidden') throw previewRefusal('failed_precondition');
      if (screened === 'unavailable') throw previewRefusal('unavailable');
      if (context.signal.aborted) throw previewRefusal('cancelled');
      return {
        mediaType,
        data: bytes.toString('base64'),
        byteLength: bytes.byteLength,
      };
    } finally {
      release();
    }
  };
}

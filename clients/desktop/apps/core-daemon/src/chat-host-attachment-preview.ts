import { Buffer } from 'node:buffer';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  ChatAttachmentPreviewError,
  attachmentPreviewRefusal,
  isNetworkOrDevicePath,
  readChatAttachmentPreview,
  within,
  type AttachmentPreviewOpenFile,
  type AttachmentPreviewRootCandidate,
} from '@canopy/core-runtime/node/chat/attachment-preview';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  CORE_CHAT_SCOPE_GRANTS,
  type CanopyCallerDescriptor,
  type CanopyQueryParams,
  type CanopyQueryResult,
} from '@canopy/protocol/canopy-core';
import { isDaemonWorkflowChatScope } from './chat-host-events';
import type { DaemonChatFileRoots } from './chat-host-file-roots';
import { assertDerivedChatStorageConfined } from './chat-host-reads';

/*
 * CAN-9199 (Ruling 16:09 Dec 13, P2): `core.chat.attachmentPreview.bytes`,
 * the daemon's side of a paired phone's attachment preview. The daemon owns
 * the chat record, the containment and the bytes; Electron main keeps the
 * stored-secret screen and answers the public `core.chat.attachmentPreview.read`
 * itself, so a picture holding a stored secret is never served by any name a
 * phone reaches. The grant `core.chat.host` keeps this read to the launching
 * desktop's proven peer.
 *
 * The rules are main's (`@canopy/core-runtime/node/chat/attachment-preview`):
 * only a committed user message of an already loaded scope, a path the
 * record lists byte for byte, inside the scope's attachments folder as the
 * file-root catalog lists it and reached from the workspace's data folder
 * through real directories. Bot homes live under `app-workspaces`, which is
 * excluded as a whole; cowork folders sit outside the workspace data folder
 * and are refused. Every refusal is a fixed message and code, never a path.
 */

type BytesParams = CanopyQueryParams<'core.chat.attachmentPreview.bytes'>;
type BytesResult = CanopyQueryResult<'core.chat.attachmentPreview.bytes'>;

/** Reads in flight across the daemon: each holds at most one 5 MiB picture. */
const ATTACHMENT_PREVIEW_READ_LIMIT = 4;

/** 0 on win32, where the lstat chain and the identity checks carry it. */
const NO_FOLLOW_FLAG = fsConstants.O_NOFOLLOW ?? 0;

/**
 * Opens a proven attachment without following a final link, then checks it
 * is the file the lookup saw and is still inside `roots`.
 */
export const openAttachmentNoFollow: AttachmentPreviewOpenFile = async (
  path,
  roots,
) => {
  if (isNetworkOrDevicePath(path))
    throw new Error('Network and device paths are not opened.');
  const canonical = await realpath(path);
  if (!roots.paths.some((root) => within(canonical, root)))
    throw new Error('The file is outside its folder.');
  const pathStat = await lstat(canonical);
  if (!pathStat.isFile()) throw new Error('Not a regular file.');
  const fileHandle = await open(
    canonical,
    fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | NO_FOLLOW_FLAG,
  );
  try {
    const fileStat = await fileHandle.stat();
    const again = await realpath(canonical);
    if (
      !fileStat.isFile() ||
      fileStat.dev !== pathStat.dev ||
      fileStat.ino !== pathStat.ino ||
      again !== canonical
    )
      throw new Error('The file changed while it was checked.');
    return { absolutePath: canonical, fileHandle, fileStat };
  } catch (error) {
    await fileHandle.close();
    throw error;
  }
};

export interface DaemonAttachmentPreviewOptions {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  /** Canonical daemon data root. */
  readonly dataRoot: string;
  /** The scopes' file-root catalog; without it every preview is refused. */
  readonly fileRoots?: DaemonChatFileRoots;
  /** Hears host faults by stage and errno code only, never a path. */
  readonly diagnose?: (stage: string, code: string) => void;
}

/** The handler for `core.chat.attachmentPreview.bytes`. */
export function createDaemonAttachmentPreviewBytes(
  options: DaemonAttachmentPreviewOptions,
): (
  params: BytesParams,
  context: {
    readonly caller: CanopyCallerDescriptor;
    readonly signal: AbortSignal;
  },
) => Promise<BytesResult> {
  const dataRoot = resolve(options.dataRoot);
  let reads = 0;
  const diagnose = (stage: string, code: string): void => {
    try {
      options.diagnose?.(stage, code);
    } catch {
      // The answer does not depend on diagnostics.
    }
  };
  /**
   * The scope's attachments folder, which must sit under its workspace's data
   * folder. It is anchored at the data root itself, so every directory from
   * there down (`workspaces`, the workspace's own folder) is proven a real
   * directory, never a link, when the read runs.
   */
  const rootsOf = async (scope: {
    projectId: string;
    worktreeId: string;
  }): Promise<readonly AttachmentPreviewRootCandidate[]> => {
    const { fileRoots } = options;
    if (!fileRoots?.resolveAttachmentsRoot) return [];
    const workspace = join(dataRoot, 'workspaces', scope.projectId);
    let root: string | null;
    try {
      root = await fileRoots.resolveAttachmentsRoot(scope);
    } catch {
      diagnose('attachment-root', 'resolve-failed');
      return [];
    }
    if (root === null) return [];
    const absolute = resolve(dataRoot, root);
    return absolute !== workspace && within(absolute, workspace)
      ? [{ anchor: dataRoot, root: absolute }]
      : [];
  };
  return async (params, context) => {
    if (reads >= ATTACHMENT_PREVIEW_READ_LIMIT)
      throw new CanopyOperationError({
        kind: 'unavailable',
        message: 'Too many attachment previews are being read.',
        retry: { kind: 'same_request' },
      });
    reads += 1;
    try {
      const { scope } = params;
      // Defense in depth: the definition already requires the grant.
      if (
        !context.caller.grants.includes(CORE_CHAT_SCOPE_GRANTS.host) ||
        scope.targetId !== undefined ||
        (scope.authorityId !== undefined &&
          scope.authorityId !== context.caller.authorityId) ||
        // Workflow attachments live in Electron main's own store.
        isDaemonWorkflowChatScope(scope.workspaceId, scope.worktreeId)
      )
        throw new ChatAttachmentPreviewError('refused');
      const repository = options.getRepository();
      if (!repository) throw new ChatAttachmentPreviewError('unavailable');
      const chatScope = {
        projectId: scope.workspaceId,
        worktreeId: scope.worktreeId,
      };
      // No folder of its own (a Bot, the Orchestrator, a Cowork entry, an
      // unlisted or absent folder): refused before the record is read.
      const roots = await rootsOf(chatScope);
      if (roots.length === 0) throw new ChatAttachmentPreviewError('refused');
      try {
        await assertDerivedChatStorageConfined(dataRoot, scope);
      } catch {
        throw new ChatAttachmentPreviewError('refused');
      }
      const preview = await readChatAttachmentPreview(
        {
          attachmentPaths: async (target) => {
            let read;
            try {
              read = await repository.readLiveCommittedMessage(
                chatScope,
                target.chatId,
                target.messageId,
              );
            } catch {
              // An unserved or unresolvable scope.
              throw new ChatAttachmentPreviewError('refused');
            }
            // Cold or draining scopes and rows not committed yet: never
            // loaded, migrated or created for a preview.
            if (read.kind !== 'read')
              throw new ChatAttachmentPreviewError('unavailable');
            return read.message?.role === 'user'
              ? read.message.attachmentPaths
              : undefined;
          },
          attachmentRoots: () => roots,
          // Every Bot home, the Orchestrator's shared folder among them.
          excludedRoots: () => [join(dataRoot, 'app-workspaces')],
        },
        {
          ...chatScope,
          chatId: scope.chatId,
          messageId: params.messageId,
          path: params.path,
        },
        { openFile: openAttachmentNoFollow, signal: context.signal, diagnose },
      );
      if (context.signal.aborted)
        throw new ChatAttachmentPreviewError('cancelled');
      const bytes = Buffer.from(
        preview.bytes.buffer,
        preview.bytes.byteOffset,
        preview.bytes.byteLength,
      );
      return {
        mediaType: preview.mediaType,
        data: bytes.toString('base64'),
        byteLength: bytes.byteLength,
      };
    } catch (error) {
      if (error instanceof CanopyOperationError) throw error;
      if (error instanceof ChatAttachmentPreviewError)
        throw attachmentPreviewRefusal(error);
      throw new CanopyOperationError(
        {
          kind: 'internal',
          message: 'Chat attachment preview read failed.',
          retry: { kind: 'never' },
        },
        error,
      );
    } finally {
      reads -= 1;
    }
  };
}

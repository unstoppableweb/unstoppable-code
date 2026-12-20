/**
 * Workspace items IPC — Notes/Prompts/Attachments for the shared activity
 * cards. Notes, prompts and attachment imports and lists are compatibility
 * projections over `core.workspace.item.*` on the desktop dispatcher:
 *
 * - Cowork workspaces keep notes, prompts, and pre-S2 attachment I/O under the
 *   brand-managed subdirs (`../lib/standalone-workspace-files`), while
 *   receipt-based rollback of promoted Cowork attachments runs exclusively on
 *   `core-daemon` (`core.workspace.item.rollbackPromoted`, CAN-4735 / CAN-9912).
 *   Chat draft files stay in private app data until promoted; discard uses core
 *   item deletion.
 * - Code workspaces store notes/prompts machine-locally under
 *   `{dataDir}/workspaces/{workspaceId}/notes|prompts/` with branch-origin
 *   tracking (`../lib/workspace-items`), and keep attachments in the
 *   per-worktree attachment dirs.
 *
 * The renderer is storage-agnostic: one `window.api.workspaceItems` surface.
 */
import { canopyPermissionDeniedError } from '@canopy/core-runtime';
import { CORE_WORKSPACE_ITEM_ROLLBACK_MAX_RECEIPTS } from '@canopy/protocol/canopy-core';
import { encodeChatDraftAttachmentScope } from '@canopy/desktop-shared/lib/chat-draft-attachment-scope';
import {
  IPC_CHANNELS,
  type DiscardDraftAttachmentsRequest,
  type DiscardDraftAttachmentsResponse,
  type RollbackPromotedAttachmentsRequest,
  type RollbackPromotedAttachmentsResponse,
  type WorkspaceAttachmentDeleteRequest,
  type WorkspaceAttachmentItem,
  type WorkspaceAttachmentsImportRequest,
  type WorkspaceAttachmentsImportResponse,
  type WorkspaceAttachmentsListRequest,
  type WorkspaceNoteDeleteRequest,
  type WorkspaceNoteItem,
  type WorkspaceNoteReadRequest,
  type WorkspaceNoteReadResponse,
  type WorkspaceNoteSaveRequest,
  type WorkspaceNotesListRequest,
  type WorkspacePromptDeleteRequest,
  type WorkspacePromptItem,
  type WorkspacePromptReadByPathRequest,
  type WorkspacePromptReadByPathResponse,
  type WorkspacePromptReadRequest,
  type WorkspacePromptReadResponse,
  type WorkspacePromptSaveRequest,
  type WorkspacePromptsListRequest,
} from '@canopy/desktop-shared/types';
import { isSafeAttachmentLeaf } from '../lib/chat-draft-attachment-files';
import { isDraftAttachmentWorkspace } from '../canopy-runtime/core-workspace-items-adapter';
import { rollbackPromotedAttachmentsInDaemon } from '../canopy-runtime/daemon-workspace-items-route';
import { preserveRuntimeCauseError } from '../canopy-runtime/runtime-cause-error';
import { readWorkspacePromptBodyByPath } from '../lib/workspace-prompt-mentions';
import { chooseFilesForEvent } from '../lib/dialog-window';
import { validateId } from '../lib/validation';
import { assertWritableScope } from '../lib/read-only-scope';
import {
  cleanupOrphanedEphemeralCoworkStages,
  discardDraftAttachmentsForIpc,
  deleteAttachmentForIpc,
  importAttachmentsForIpc,
  listAttachmentsForIpc,
  resolveWorkspaceItemsChannelScope,
  type WorkspaceItemsDispatcher,
} from '../canopy-runtime/workspace-item-attachments-dispatch';
import {
  deleteTextItemForIpc,
  listTextItemsForIpc,
  readTextItemForIpc,
  saveTextItemForIpc,
} from '../canopy-runtime/workspace-item-notes-dispatch';
import type { DesktopIpcCallerResolver } from './file-tree';
import { registerIpcHandler } from './register';

/** The dispatcher and caller resolver the workspace item channels project onto. */
export interface WorkspaceItemsIpcRuntime {
  dispatcher: WorkspaceItemsDispatcher;
  resolveCaller: DesktopIpcCallerResolver;
  /** Optional override for tests wiring an in-memory daemon route. */
  rollbackPromotedAttachments?: typeof rollbackPromotedAttachmentsInDaemon;
}

function assertLocalDraftAttachmentAccess(
  caller: ReturnType<DesktopIpcCallerResolver>,
  projectId: unknown,
): asserts projectId is string {
  if (caller.principalId !== 'local-desktop-user')
    throw canopyPermissionDeniedError();
  validateId(projectId, 'projectId');
  assertWritableScope(projectId);
  if (!isDraftAttachmentWorkspace(projectId))
    throw new Error('Project does not support draft attachments');
}

export function registerWorkspaceItemHandlers(
  runtime: WorkspaceItemsIpcRuntime,
): void {
  // Clean up any ephemeral Cowork attachment staging directories left behind by
  // an interrupted prior process, independent of future imports (CAN-9912).
  void cleanupOrphanedEphemeralCoworkStages().catch(() => undefined);

  // Notes and prompts: core.workspace.item.list, get, upsert and delete. Each
  // handler reads its fields first, so a missing payload keeps its legacy
  // TypeError.
  registerIpcHandler<[WorkspaceNotesListRequest], WorkspaceNoteItem[]>(
    IPC_CHANNELS.workspaceNotesList,
    async (event, req) => {
      const projectId = req.projectId;
      return listTextItemsForIpc(
        runtime.dispatcher,
        runtime.resolveCaller(event),
        'note',
        projectId,
      );
    },
  );

  registerIpcHandler<[WorkspaceNoteReadRequest], WorkspaceNoteReadResponse>(
    IPC_CHANNELS.workspaceNotesRead,
    async (event, req) => {
      const projectId = req.projectId;
      const noteId = req.noteId;
      return readTextItemForIpc(
        runtime.dispatcher,
        runtime.resolveCaller(event),
        'note',
        projectId,
        noteId,
      );
    },
  );

  registerIpcHandler<[WorkspaceNoteSaveRequest], WorkspaceNoteItem>(
    IPC_CHANNELS.workspaceNotesSave,
    async (event, req) => {
      const projectId = req.projectId;
      const noteId = req.noteId;
      const title = req.title;
      const content = req.content;
      const originWorktreeId = req.originWorktreeId;
      return saveTextItemForIpc(
        runtime.dispatcher,
        runtime.resolveCaller(event),
        'note',
        {
          projectId,
          ...(noteId !== undefined ? { itemId: noteId } : {}),
          title,
          content,
          ...(originWorktreeId !== undefined ? { originWorktreeId } : {}),
        },
      );
    },
  );

  registerIpcHandler<[WorkspaceNoteDeleteRequest], void>(
    IPC_CHANNELS.workspaceNotesDelete,
    async (event, req) => {
      const projectId = req.projectId;
      const noteId = req.noteId;
      await deleteTextItemForIpc(
        runtime.dispatcher,
        runtime.resolveCaller(event),
        'note',
        projectId,
        noteId,
      );
    },
  );

  registerIpcHandler<[WorkspacePromptsListRequest], WorkspacePromptItem[]>(
    IPC_CHANNELS.workspacePromptsList,
    async (event, req) => {
      const projectId = req.projectId;
      return listTextItemsForIpc(
        runtime.dispatcher,
        runtime.resolveCaller(event),
        'prompt',
        projectId,
      );
    },
  );

  registerIpcHandler<[WorkspacePromptReadRequest], WorkspacePromptReadResponse>(
    IPC_CHANNELS.workspacePromptsRead,
    async (event, req) => {
      const projectId = req.projectId;
      const promptId = req.promptId;
      return readTextItemForIpc(
        runtime.dispatcher,
        runtime.resolveCaller(event),
        'prompt',
        projectId,
        promptId,
      );
    },
  );

  registerIpcHandler<
    [WorkspacePromptReadByPathRequest],
    WorkspacePromptReadByPathResponse
  >(IPC_CHANNELS.workspacePromptsReadByPath, async (_event, req) => {
    validateId(req.projectId, 'projectId');
    // shortcut: prompt-mention expansion reads by host path until provider
    // prompt consumption moves to core (Phase 5 inventory debt). Path
    // validation and the read live in the shared main lib so the portal send
    // path's expansion enforces the exact same containment.
    return {
      content: await readWorkspacePromptBodyByPath(
        req.projectId,
        req.absolutePath,
      ),
    };
  });

  registerIpcHandler<[WorkspacePromptSaveRequest], WorkspacePromptItem>(
    IPC_CHANNELS.workspacePromptsSave,
    async (event, req) => {
      const projectId = req.projectId;
      const promptId = req.promptId;
      const title = req.title;
      const content = req.content;
      const originWorktreeId = req.originWorktreeId;
      return saveTextItemForIpc(
        runtime.dispatcher,
        runtime.resolveCaller(event),
        'prompt',
        {
          projectId,
          ...(promptId !== undefined ? { itemId: promptId } : {}),
          title,
          content,
          ...(originWorktreeId !== undefined ? { originWorktreeId } : {}),
        },
      );
    },
  );

  registerIpcHandler<[WorkspacePromptDeleteRequest], void>(
    IPC_CHANNELS.workspacePromptsDelete,
    async (event, req) => {
      const projectId = req.projectId;
      const promptId = req.promptId;
      await deleteTextItemForIpc(
        runtime.dispatcher,
        runtime.resolveCaller(event),
        'prompt',
        projectId,
        promptId,
      );
    },
  );

  registerIpcHandler<
    [WorkspaceAttachmentsListRequest],
    WorkspaceAttachmentItem[]
  >(IPC_CHANNELS.workspaceAttachmentsList, async (event, req) => {
    // core.workspace.item.list; read the fields first so a missing payload
    // keeps its legacy TypeError.
    const projectId = req.projectId;
    const worktreeId = req.worktreeId;
    return listAttachmentsForIpc(
      runtime.dispatcher,
      runtime.resolveCaller(event),
      projectId,
      worktreeId,
    );
  });

  registerIpcHandler<
    [WorkspaceAttachmentsImportRequest],
    WorkspaceAttachmentsImportResponse
  >(IPC_CHANNELS.workspaceAttachmentsImport, async (event, req) => {
    validateId(req.projectId, 'projectId');
    validateId(req.worktreeId, 'worktreeId');
    assertWritableScope(req.projectId);
    const caller = runtime.resolveCaller(event);

    const hasClipboardItems =
      req.clipboardItems !== undefined && req.clipboardItems.length > 0;
    // The native chooser stays in this host handler; only its picks travel.
    const selectedFilePaths =
      req.filePaths.length > 0 || hasClipboardItems
        ? req.filePaths
        : await chooseFilesForEvent(event, 'Import attachments');
    if (selectedFilePaths.length === 0 && !hasClipboardItems) {
      return { attachments: [] };
    }

    // core.workspace.item.import; Cowork and App Advisor keep workspace-level
    // attachments even when Electron's in-memory registry cache is cold.
    const scope = await resolveWorkspaceItemsChannelScope(
      req.projectId,
      req.worktreeId,
    );
    return {
      attachments: await importAttachmentsForIpc(runtime.dispatcher, caller, {
        scope,
        filePaths: selectedFilePaths,
        clipboardItems: req.clipboardItems ?? [],
      }),
    };
  });

  registerIpcHandler<[WorkspaceAttachmentDeleteRequest], void>(
    IPC_CHANNELS.workspaceAttachmentsDelete,
    async (event, req) => {
      // core.workspace.item.delete; read the fields first so a missing payload
      // keeps its legacy TypeError.
      const projectId = req.projectId;
      const worktreeId = req.worktreeId;
      const filename = req.filename;
      await deleteAttachmentForIpc(
        runtime.dispatcher,
        runtime.resolveCaller(event),
        projectId,
        worktreeId,
        filename,
      );
    },
  );

  registerIpcHandler<
    [DiscardDraftAttachmentsRequest],
    DiscardDraftAttachmentsResponse
  >(IPC_CHANNELS.workspaceAttachmentsDiscardDraft, async (event, request) => {
    const caller = runtime.resolveCaller(event);
    assertLocalDraftAttachmentAccess(caller, request.projectId);
    const scopeId = encodeChatDraftAttachmentScope(request.chatId);
    if (!scopeId) throw new Error('Invalid chat draft attachment scope');
    if (
      request.filenames !== undefined &&
      (!Array.isArray(request.filenames) ||
        !Array.from(request.filenames).every(isSafeAttachmentLeaf))
    ) {
      throw new Error('Invalid draft attachment filename');
    }
    return discardDraftAttachmentsForIpc(
      runtime.dispatcher,
      caller,
      {
        workspaceId: request.projectId,
        worktreeId: scopeId,
      },
      request.filenames,
    );
  });

  registerIpcHandler<
    [RollbackPromotedAttachmentsRequest],
    RollbackPromotedAttachmentsResponse
  >(
    IPC_CHANNELS.workspaceAttachmentsRollbackPromoted,
    async (event, request) => {
      assertLocalDraftAttachmentAccess(
        runtime.resolveCaller(event),
        request.projectId,
      );
      if (
        !Array.isArray(request.receipts) ||
        request.receipts.length > CORE_WORKSPACE_ITEM_ROLLBACK_MAX_RECEIPTS
      )
        throw new Error('Invalid attachment receipts');
      if (request.reconcileOnly !== undefined && request.reconcileOnly !== true)
        throw new Error('Invalid attachment receipt reconciliation mode');
      const seen = new Set<string>();
      for (const receipt of request.receipts) {
        if (
          !receipt ||
          !isSafeAttachmentLeaf(receipt.filename) ||
          !Number.isSafeInteger(receipt.sizeBytes) ||
          receipt.sizeBytes < 0 ||
          typeof receipt.createdAt !== 'string' ||
          receipt.createdAt.length > 64
        )
          throw new Error('Invalid attachment receipt');
        const filenameKey = receipt.filename.normalize('NFD').toLowerCase();
        if (seen.has(filenameKey))
          throw new Error('Duplicate attachment receipt');
        const time = Date.parse(receipt.createdAt);
        if (
          !Number.isFinite(time) ||
          new Date(time).toISOString() !== receipt.createdAt
        )
          throw new Error('Invalid attachment receipt timestamp');
        seen.add(filenameKey);
      }
      const rollbackParams: Parameters<
        typeof rollbackPromotedAttachmentsInDaemon
      >[0] = {
        workspaceId: request.projectId,
        receipts: request.receipts,
        ...(request.reconcileOnly ? { reconcileOnly: true } : {}),
      };
      return preserveRuntimeCauseError(
        runtime.rollbackPromotedAttachments
          ? runtime.rollbackPromotedAttachments(rollbackParams)
          : rollbackPromotedAttachmentsInDaemon(rollbackParams),
      );
    },
  );
}

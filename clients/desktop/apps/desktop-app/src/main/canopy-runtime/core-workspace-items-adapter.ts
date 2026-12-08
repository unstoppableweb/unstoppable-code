import { AsyncLocalStorage } from 'node:async_hooks';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  LEGACY_PIPELINE_EDITOR_READ_ONLY_MESSAGE,
  LegacyPipelineEditorScopeReadOnlyError,
  isLegacyPipelineEditorScope,
} from '../lib/legacy-pipeline-editor-scope';
import {
  isReadOnlyWorkflowArchiveScope,
  WORKFLOW_ARCHIVE_READ_ONLY_MESSAGE,
} from '../lib/retired-chat-scope-guard';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import {
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  type ClipboardAttachmentData,
} from '@canopy/desktop-shared/types';
import { getWorkflowAttachmentStore } from '../pipeline-editor/workflow-attachments';
import {
  assertWorkflowChatScopeAccess,
  runWithWorkflowScopeAccess,
} from '../pipeline-editor/workflow-scope-access';
import { isWorkflowAssistantChatScope } from '../lib/resolve-worktree';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { getCoworkManagedSubdir } from '@canopy/desktop-shared/node/lib/cowork-managed-dir';
import type { CoreWorkspaceItemScope } from '@canopy/core-runtime/node/workspace/workspace-item-ids';
import {
  createCoreWorkspaceItemHandlers,
  type CoreWorkspaceAttachmentEntry,
  type CoreWorkspaceAttachmentsHost,
  type CoreWorkspaceItemHandlerOptions,
  type CoreWorkspaceItemHandlers,
  type CoreWorkspaceItemScopeHost,
} from '@canopy/core-runtime/node/workspace/workspace-items';
import { guardBotEntry, guardBotStorage } from '../bots/bot-entry-guard';
import { listAttachmentsInDir } from '../lib/agent-attachments';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import {
  getBotHomeDirForProjectId,
  getCoworkWorkspaceRootDir,
  getWorkspaceWorktreeAttachmentsDir,
  getWorktreeAttachmentsDir,
} from '../lib/paths';
import {
  ATTACHMENT_EXTENSION_TOO_LONG_MESSAGE,
  copyAttachmentFileToDir,
  importAttachment as importCoworkAttachment,
  importClipboardAttachment as importCoworkClipboardAttachment,
  writeClipboardAttachmentToDir,
} from '../lib/standalone-workspace-files';
import { IdentifierValidationError, validateId } from '../lib/validation';
import {
  isMultiRepoWorkspace,
  isWorkEntryWorkspace,
} from '../lib/workspace-registry';
import { listWorkEntryAttachments } from '../services/workspace-items-service';

/*
 * The desktop host behind `core.workspace.item.*`. It classifies scopes for
 * every kind, resolves each attachments store from trusted state and keeps
 * the existing copy helpers as the writers. Host paths never reach the
 * operations: sources arrive as handles issued for one call, and only this
 * module maps an item back to the host path the legacy channels return.
 */

/**
 * A per-call slot the legacy projections fill before dispatch and the host
 * binding reads during it (AsyncLocalStorage), so call-scoped host state
 * never outlives the call. CAN-4152 creates its own slots for notes and
 * prompts.
 */
export interface WorkspaceItemsCallSlot<Value> {
  run<Result>(value: Value, operation: () => Promise<Result>): Promise<Result>;
  current(): Value | undefined;
}

export function createWorkspaceItemsCallSlot<
  Value,
>(): WorkspaceItemsCallSlot<Value> {
  const storage = new AsyncLocalStorage<Value>();
  return {
    run: (value, operation) => storage.run(value, operation),
    current: () => storage.getStore(),
  };
}

/** A file the user picked or dropped, or clipboard bytes, for one import. */
export type AttachmentImportInput =
  | { readonly kind: 'file'; readonly path: string }
  | { readonly kind: 'clipboard'; readonly item: ClipboardAttachmentData };

export interface AttachmentImportCall {
  /** One handle per input, in input order. */
  readonly handles: readonly string[];
  readonly inputs: ReadonlyMap<string, AttachmentImportInput>;
  /** The host error of each failed source, for the legacy projections. */
  readonly failures: Map<string, unknown>;
}

// Handles resolve only inside the call that issued them, so neither paths
// nor clipboard bytes outlive it.
const importCalls = createWorkspaceItemsCallSlot<AttachmentImportCall>();

export function createAttachmentImportCall(
  inputs: readonly AttachmentImportInput[],
): AttachmentImportCall {
  const entries = inputs.map((input): [string, AttachmentImportInput] => [
    `h-${randomBytes(16).toString('hex')}`,
    input,
  ]);
  return {
    handles: entries.map(([handle]) => handle),
    inputs: new Map(entries),
    failures: new Map(),
  };
}

export function runAttachmentImportCall<Result>(
  call: AttachmentImportCall,
  operation: () => Promise<Result>,
): Promise<Result> {
  return importCalls.run(call, operation);
}

class UnknownAttachmentSourceError extends Error {
  public constructor() {
    super('The attachment source is not available to this call.');
    this.name = 'UnknownAttachmentSourceError';
  }
}

/**
 * The scope id of a workflow assistant scope, whose attachments live sealed in
 * the workflow attachment store and never in a worktree folder; `null` for
 * every other scope. Refuses one before phase 01g admits them, so no import
 * can land in a plaintext folder first.
 */
export function workflowAttachmentScopeId(
  scope: CoreWorkspaceItemScope,
): string | null {
  return scope.worktreeId !== null &&
    isWorkflowAssistantChatScope(scope.workspaceId, scope.worktreeId)
    ? scope.worktreeId
    : null;
}

/**
 * A Cowork workspace or Bot's working folder: a custom Bot's own home
 * (CAN-7410), the Orchestrator home for the default Bot. A path only: each
 * entry that reads, writes or copies out of it runs the Bot entry guard.
 */
export function workEntryHomeDir(projectId: string): string {
  if (isBotProjectId(projectId)) return getBotHomeDirForProjectId(projectId);
  return getCoworkWorkspaceRootDir(resolveCoworkWorkspaceId(projectId));
}

/**
 * A scope's attachments folder: the worktree's own folder (multi-repo
 * workspaces under `workspaces/`, app-managed IDs under `app-workspaces/`),
 * or a Cowork or App Advisor workspace's shared folder. Null when the scope
 * has none.
 */
export function attachmentStoreDir(
  scope: CoreWorkspaceItemScope,
): string | null {
  const { workspaceId, worktreeId } = scope;
  const workflowScopeId = workflowAttachmentScopeId(scope);
  if (workflowScopeId !== null)
    return getWorkflowAttachmentStore().scopeDir(workflowScopeId);
  if (worktreeId === null)
    return isWorkEntryWorkspace(workspaceId)
      ? getCoworkManagedSubdir(workEntryHomeDir(workspaceId), 'attachments')
      : null;
  return isMultiRepoWorkspace(workspaceId)
    ? getWorkspaceWorktreeAttachmentsDir(workspaceId, worktreeId)
    : getWorktreeAttachmentsDir(workspaceId, worktreeId);
}

/** The trusted host path of an attachment item, for local path projection. */
export function attachmentHostPath(
  scope: CoreWorkspaceItemScope,
  filename: string,
): string {
  const workflowScopeId = workflowAttachmentScopeId(scope);
  if (workflowScopeId !== null)
    return getWorkflowAttachmentStore().blobPath(workflowScopeId, filename);
  const dir = attachmentStoreDir(scope);
  if (dir === null) throw new Error('This scope has no attachments folder.');
  return join(dir, filename);
}

async function copyInto(
  scope: CoreWorkspaceItemScope,
  input: AttachmentImportInput,
): Promise<CoreWorkspaceAttachmentEntry> {
  const { workspaceId } = scope;
  const workflowScopeId = workflowAttachmentScopeId(scope);
  if (workflowScopeId !== null) {
    const store = getWorkflowAttachmentStore();
    return input.kind === 'clipboard'
      ? store.importBytes(workflowScopeId, {
          filename: input.item.filename,
          bytes: input.item.data,
        })
      : store.importFile(workflowScopeId, input.path);
  }
  const dir = attachmentStoreDir(scope);
  if (dir === null) throw new Error('This scope has no attachments folder.');
  // A custom Bot's per-entry attachments sit in its folder (CAN-7448): the
  // Bot must be active with Labs on and the folder link-free. The
  // workspace-level helpers run the same guard themselves.
  if (scope.worktreeId !== null) await guardBotEntry(workspaceId, [dir]);
  // The workspace-level helpers resolve the same shared folder themselves.
  const copied =
    scope.worktreeId === null
      ? input.kind === 'clipboard'
        ? await importCoworkClipboardAttachment(workspaceId, input.item)
        : await importCoworkAttachment(workspaceId, input.path)
      : input.kind === 'clipboard'
        ? await writeClipboardAttachmentToDir(dir, input.item)
        : await copyAttachmentFileToDir(dir, input.path);
  return {
    name: copied.filename,
    sizeBytes: copied.sizeBytes ?? 0,
    createdAt: copied.createdAt,
  };
}

/** Scope classes for every item kind, with the legacy ID messages. */
export const desktopWorkspaceItemScopeHost: CoreWorkspaceItemScopeHost = {
  classify(scope) {
    validateId(scope.workspaceId, 'projectId');
    if (scope.worktreeId !== null) validateId(scope.worktreeId, 'worktreeId');
    if (scope.workspaceId === SHARED_CONTAINER_VIEWER_PROJECT_ID)
      return 'viewer';
    return isWorkEntryWorkspace(scope.workspaceId) ? 'workEntry' : 'code';
  },
  isInvalidScope: (error) => error instanceof IdentifierValidationError,
};

export const desktopWorkspaceAttachmentsHost: CoreWorkspaceAttachmentsHost = {
  storeKey(scope) {
    const dir = attachmentStoreDir(scope);
    if (dir === null) throw new Error('This scope has no attachments folder.');
    return dir;
  },
  async list(scope) {
    const workflowScopeId = workflowAttachmentScopeId(scope);
    // CAN-8244 phase 01f2: only for the scope's pinned owner, checked before
    // the listing and again before it is returned.
    if (workflowScopeId !== null)
      return runWithWorkflowScopeAccess(
        { projectId: scope.workspaceId, worktreeId: workflowScopeId },
        () => getWorkflowAttachmentStore().list(workflowScopeId),
      );
    const dir = attachmentStoreDir(scope);
    if (dir === null) return [];
    const items =
      scope.worktreeId === null
        ? await listWorkEntryAttachments(scope.workspaceId)
        : await listAttachmentsInDir(dir);
    return items.map(({ filename, sizeBytes, createdAt }) => ({
      name: filename,
      sizeBytes,
      createdAt,
    }));
  },
  async importSource(scope, source) {
    // CAN-8244 phase 01f2: a workflow scope takes imports only from its
    // pinned owner.
    const targetWorkflowScopeId = workflowAttachmentScopeId(scope);
    if (targetWorkflowScopeId !== null)
      await assertWorkflowChatScopeAccess(
        scope.workspaceId,
        targetWorkflowScopeId,
      );
    if (source.kind === 'item') {
      const sourceWorkflowScopeId = workflowAttachmentScopeId(source.scope);
      if (sourceWorkflowScopeId !== null) {
        // A sealed attachment is copied only within its own scope, so its
        // bytes are never decrypted into a plaintext store or another
        // owner's scope.
        if (sourceWorkflowScopeId !== workflowAttachmentScopeId(scope))
          throw new UnknownAttachmentSourceError();
        const store = getWorkflowAttachmentStore();
        const sealed = await store.read(sourceWorkflowScopeId, source.name);
        if (!sealed) throw new UnknownAttachmentSourceError();
        return store.importBytes(sourceWorkflowScopeId, {
          filename: sealed.metadata.originalFilename,
          bytes: sealed.bytes,
        });
      }
      const dir = attachmentStoreDir(source.scope);
      if (dir === null) throw new UnknownAttachmentSourceError();
      const path = join(dir, source.name);
      // Nothing is copied out of a custom Bot's folder through a link, or
      // for a Bot that is gone or hidden by Labs (CAN-7448). Its shared
      // attachments sit in its home (CAN-7410), under the home's entry guard.
      if (source.scope.worktreeId !== null)
        await guardBotStorage(source.scope.workspaceId, [dir, path]);
      else await guardBotEntry(source.scope.workspaceId, [dir, path]);
      return copyInto(scope, { kind: 'file', path });
    }
    const call = importCalls.current();
    const input = call?.inputs.get(source.handle);
    if (!call || !input) throw new UnknownAttachmentSourceError();
    try {
      return await copyInto(scope, input);
    } catch (error) {
      call.failures.set(source.handle, error);
      throw error;
    }
  },
  async authorizeImport(scope) {
    // Phase 01g3: the legacy Pipeline Editor scope takes no new attachments.
    // Core callers get the operation's read-only refusal; the attachment
    // channels get its typed cause.
    if (
      scope.worktreeId !== null &&
      isLegacyPipelineEditorScope(scope.workspaceId, scope.worktreeId)
    )
      throw new CanopyOperationError(
        {
          kind: 'failed_precondition',
          code: 'core.workspace.item.readOnlyScope',
          message: LEGACY_PIPELINE_EDITOR_READ_ONLY_MESSAGE,
          retry: { kind: 'never' },
        },
        new LegacyPipelineEditorScopeReadOnlyError(),
      );
    if (
      scope.worktreeId !== null &&
      isReadOnlyWorkflowArchiveScope(scope.workspaceId, scope.worktreeId)
    ) {
      throw new CanopyOperationError({
        kind: 'failed_precondition',
        code: 'core.workspace.item.readOnlyScope',
        message: WORKFLOW_ARCHIVE_READ_ONLY_MESSAGE,
        retry: { kind: 'never' },
      });
    }
    // CAN-8244 phase 01f2: checked before the import's idempotency replay,
    // so a replayed receipt reaches only the pinned owner too.
    const workflowScopeId = workflowAttachmentScopeId(scope);
    if (workflowScopeId !== null)
      await assertWorkflowChatScopeAccess(scope.workspaceId, workflowScopeId);
  },
  classifyFailure(error) {
    if (error instanceof UnknownAttachmentSourceError) return 'unknownHandle';
    if (
      error instanceof Error &&
      error.message === ATTACHMENT_EXTENSION_TOO_LONG_MESSAGE
    )
      return 'filenameInvalid';
    return null;
  },
};

/**
 * The one `core.workspace.item` owner's handlers. The desktop runtime passes
 * the note and prompt providers (core-workspace-note-items-host).
 */
export function createCoreWorkspaceItemsAdapter(
  options: Partial<CoreWorkspaceItemHandlerOptions> = {},
): CoreWorkspaceItemHandlers {
  return createCoreWorkspaceItemHandlers({
    ...options,
    scopes: options.scopes ?? desktopWorkspaceItemScopeHost,
    attachments: options.attachments ?? desktopWorkspaceAttachmentsHost,
  });
}

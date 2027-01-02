import { AsyncLocalStorage } from 'node:async_hooks';
import { rm } from 'node:fs/promises';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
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
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { realpath } from 'node:fs/promises';
import {
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
  type ClipboardAttachmentData,
} from '@canopy/desktop-shared/types';
import { getWorkflowAttachmentStore } from '../pipeline-editor/workflow-attachments';
import {
  assertWorkflowChatScopeAccess,
  runWithWorkflowScopeAccess,
} from '../pipeline-editor/workflow-scope-access';
import { isWorkflowAssistantChatScope } from '../lib/resolve-worktree';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  CORE_WORKSPACE_ITEM_LIST_MAX_LIMIT,
  type CoreWorkspaceItemListResult,
} from '@canopy/protocol/canopy-core';
import { isOrgDefaultCoworkWorkspaceId } from '@canopy/protocol/ui-labels';
import {
  CHAT_DRAFT_ATTACHMENT_SCOPE_PREFIX,
  parseChatDraftAttachmentScope,
  encodeChatDraftAttachmentScope,
} from '@canopy/desktop-shared/lib/chat-draft-attachment-scope';
import { getCoworkManagedSubdir } from '@canopy/desktop-shared/node/lib/cowork-managed-dir';
import { readCoworkMigrationWorkspaceId } from '@canopy/core-runtime/node/workspace/cowork-migration-lookup';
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
  coworkWorkspaceRootDirFor,
  getBotHomeDirForProjectId,
  getChatDraftAttachmentsDir,
  getChatDraftAttachmentsRoot,
  getCoworkWorkspaceRootDir,
  getDataDir,
  getWorkspaceWorktreeAttachmentsDir,
  getWorktreeAttachmentsDir,
} from '../lib/paths';
import {
  ATTACHMENT_EXTENSION_TOO_LONG_MESSAGE,
  copyAttachmentFileToDir,
  deleteAttachment as deleteCoworkAttachment,
  getResolvedCoworkWorkspaceOverride,
  importAttachment as importCoworkAttachment,
  importClipboardAttachment as importCoworkClipboardAttachment,
  withRegularAttachmentSource,
  writeStagedOrPromotedAttachment,
  writeClipboardAttachmentToDir,
} from '../lib/standalone-workspace-files';
import { isPathInside } from '../lib/path-safety';
import { withWorkspaceTargetRuntimeStartReservation } from '../lib/workspace-target-exclusion';
import { IdentifierValidationError, validateId } from '../lib/validation';
import {
  getWorkspaceType,
  isMultiRepoWorkspace,
  isWorkEntryWorkspace,
} from '../lib/workspace-registry';
import { listWorkEntryAttachments } from '../services/workspace-items-service';
import {
  checkedChatDraftAttachment,
  deleteChatDraftAttachment,
  listChatDraftAttachments,
  writeChatDraftAttachment,
} from '../lib/chat-draft-attachment-files';
import {
  listCoworkAttachmentsInDaemon,
  withDaemonWorkspaceItems,
} from './daemon-workspace-items-route';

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

export type AttachmentImportInput =
  | { readonly kind: 'file'; readonly path: string }
  | { readonly kind: 'clipboard'; readonly item: ClipboardAttachmentData };

export interface AttachmentImportCall {
  readonly handles: readonly string[];
  readonly inputs: ReadonlyMap<string, AttachmentImportInput>;
  readonly failures: Map<string, unknown>;
}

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

export class UnknownAttachmentSourceError extends Error {
  public constructor() {
    super('The attachment source is not available to this call.');
    this.name = 'UnknownAttachmentSourceError';
  }
}

function coworkAttachmentsServedByDaemon(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: 'core.workspace.item.kindUnavailable',
    message: "This workspace's attachments are kept by the background service.",
    retry: { kind: 'never' },
  });
}

export function workflowAttachmentScopeId(
  scope: CoreWorkspaceItemScope,
): string | null {
  return scope.worktreeId !== null &&
    isWorkflowAssistantChatScope(scope.workspaceId, scope.worktreeId)
    ? scope.worktreeId
    : null;
}

export function workEntryHomeDir(projectId: string): string {
  if (isBotProjectId(projectId)) return getBotHomeDirForProjectId(projectId);
  const override = getResolvedCoworkWorkspaceOverride(projectId);
  if (override !== null) {
    return coworkWorkspaceRootDirFor(
      override.workspaceId,
      override.externalRoot ?? undefined,
    );
  }
  return getCoworkWorkspaceRootDir(resolveCoworkWorkspaceId(projectId));
}

export function isDraftAttachmentWorkspace(projectId: string): boolean {
  if (
    projectId === STANDALONE_CHAT_PROJECT_ID ||
    isBotProjectId(projectId) ||
    !encodeChatDraftAttachmentScope(projectId)
  )
    return false;
  const resolvedId = resolveCoworkWorkspaceId(projectId);
  if (resolvedId === STANDALONE_CHAT_PROJECT_ID || isBotProjectId(resolvedId))
    return false;
  const type = getWorkspaceType(resolvedId);
  return (
    type === 'cowork' ||
    (type === null && isOrgDefaultCoworkWorkspaceId(resolvedId))
  );
}

function draftAttachmentDir(scope: CoreWorkspaceItemScope): string | null {
  const chatId = parseChatDraftAttachmentScope(scope.worktreeId);
  return chatId !== null && isDraftAttachmentWorkspace(scope.workspaceId)
    ? getChatDraftAttachmentsDir(scope.workspaceId, chatId)
    : null;
}

function isDraftAttachmentScope(scope: CoreWorkspaceItemScope): boolean {
  return (
    scope.worktreeId?.startsWith(CHAT_DRAFT_ATTACHMENT_SCOPE_PREFIX) === true
  );
}

export function attachmentStoreDir(
  scope: CoreWorkspaceItemScope,
): string | null {
  const { workspaceId, worktreeId } = scope;
  const workflowScopeId = workflowAttachmentScopeId(scope);
  if (workflowScopeId !== null)
    return getWorkflowAttachmentStore().scopeDir(workflowScopeId);
  if (isDraftAttachmentScope(scope)) return draftAttachmentDir(scope);
  if (worktreeId === null)
    return isWorkEntryWorkspace(workspaceId) ||
      isDraftAttachmentWorkspace(workspaceId)
      ? getCoworkManagedSubdir(workEntryHomeDir(workspaceId), 'attachments')
      : null;
  return isMultiRepoWorkspace(workspaceId)
    ? getWorkspaceWorktreeAttachmentsDir(workspaceId, worktreeId)
    : getWorktreeAttachmentsDir(workspaceId, worktreeId);
}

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

export interface StagedAttachmentRef {
  readonly workspaceId: string;
  readonly draftScopeId: string;
  readonly filename: string;
  readonly path: string;
}

export async function resolveStagedAttachmentRef(
  path: string,
  workspaceId: string,
): Promise<StagedAttachmentRef | null> {
  const root = getChatDraftAttachmentsRoot();
  const candidate = resolve(path);
  if (!isPathInside(root, candidate)) {
    const canonicalRoot = await realpath(dirname(root)).then(
      (base) => join(base, basename(root)),
      () => root,
    );
    const canonical = await realpath(candidate).catch(() => candidate);
    if (isPathInside(canonicalRoot, canonical))
      throw new UnknownAttachmentSourceError();
    return null;
  }
  const [sourceProjectId, sourceChatId, sourceName, ...rest] = relative(
    root,
    candidate,
  ).split(sep);
  const draftScopeId = encodeChatDraftAttachmentScope(sourceChatId);
  let sameWorkspace =
    sourceProjectId === workspaceId ||
    resolveCoworkWorkspaceId(sourceProjectId) ===
      resolveCoworkWorkspaceId(workspaceId);
  if (!sameWorkspace && sourceProjectId) {
    const dataRoot = getDataDir();
    const [resolvedSourceId, resolvedTargetId] = await Promise.all([
      readCoworkMigrationWorkspaceId(dataRoot, sourceProjectId),
      readCoworkMigrationWorkspaceId(dataRoot, workspaceId),
    ]);
    sameWorkspace =
      resolvedSourceId === workspaceId ||
      sourceProjectId === resolvedTargetId ||
      resolvedSourceId === resolvedTargetId;
  }
  if (!sameWorkspace || !draftScopeId || !sourceName || rest.length > 0)
    throw new UnknownAttachmentSourceError();
  const source = await checkedChatDraftAttachment(
    dirname(candidate),
    sourceName,
  );
  if (!source) throw new UnknownAttachmentSourceError();
  return {
    workspaceId: sourceProjectId,
    draftScopeId,
    filename: sourceName,
    path: source,
  };
}

async function writeUnlessRemoving<T>(
  workspaceId: string,
  worktreeId: string,
  write: () => Promise<T>,
): Promise<T> {
  const { hasConfirmedWorktreeDataHold } =
    await import('../lib/worktree-data-purge-queue');
  return withWorkspaceTargetRuntimeStartReservation(
    workspaceId,
    worktreeId,
    async () => {
      if (hasConfirmedWorktreeDataHold(workspaceId, worktreeId))
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          message:
            'This worktree is being archived or deleted, so the attachment was not added. Retry after that finishes.',
          details: { fence: 'held' },
          retry: { kind: 'never' },
        });
      return write();
    },
  );
}

async function copyInto(
  scope: CoreWorkspaceItemScope,
  input: AttachmentImportInput,
): Promise<CoreWorkspaceAttachmentEntry> {
  const { workspaceId } = scope;
  const workflowScopeId = workflowAttachmentScopeId(scope);
  const stagedSource =
    input.kind === 'file'
      ? await resolveStagedAttachmentRef(input.path, workspaceId)
      : null;
  if (stagedSource) {
    if (
      workflowScopeId !== null ||
      scope.worktreeId !== null ||
      !isDraftAttachmentWorkspace(workspaceId)
    )
      throw new UnknownAttachmentSourceError();
    throw coworkAttachmentsServedByDaemon();
  }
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
  if (isDraftAttachmentScope(scope)) {
    return writeChatDraftAttachment(dir, async (checked, names) => {
      const copied = await (input.kind === 'clipboard'
        ? writeStagedOrPromotedAttachment(
            checked,
            input.item.filename,
            () => input.item.data,
            names,
          )
        : withRegularAttachmentSource(input.path, (read) =>
            writeStagedOrPromotedAttachment(
              checked,
              basename(input.path),
              read,
              names,
            ),
          ));
      return {
        name: copied.filename,
        sizeBytes: copied.sizeBytes,
        createdAt: copied.createdAt,
      };
    });
  }
  if (scope.worktreeId === null && !isBotProjectId(workspaceId)) {
    throw coworkAttachmentsServedByDaemon();
  }
  if (scope.worktreeId !== null) await guardBotEntry(workspaceId, [dir]);
  const copied =
    scope.worktreeId === null
      ? input.kind === 'clipboard'
        ? await importCoworkClipboardAttachment(workspaceId, input.item)
        : await importCoworkAttachment(workspaceId, input.path)
      : await writeUnlessRemoving(workspaceId, scope.worktreeId, () =>
          input.kind === 'clipboard'
            ? writeClipboardAttachmentToDir(dir, input.item)
            : copyAttachmentFileToDir(dir, input.path),
        );
  return {
    name: copied.filename,
    sizeBytes: copied.sizeBytes ?? 0,
    createdAt: copied.createdAt,
  };
}

export const desktopWorkspaceItemScopeHost: CoreWorkspaceItemScopeHost = {
  classify(scope) {
    validateId(scope.workspaceId, 'projectId');
    if (scope.worktreeId !== null) validateId(scope.worktreeId, 'worktreeId');
    if (scope.workspaceId === SHARED_CONTAINER_VIEWER_PROJECT_ID)
      return 'viewer';
    if (getResolvedCoworkWorkspaceOverride(scope.workspaceId) !== null)
      return 'workEntry';
    const resolvedId = resolveCoworkWorkspaceId(scope.workspaceId);
    return isWorkEntryWorkspace(scope.workspaceId) ||
      isWorkEntryWorkspace(resolvedId) ||
      isDraftAttachmentWorkspace(scope.workspaceId)
      ? 'workEntry'
      : 'code';
  },
  isInvalidScope: (error) => error instanceof IdentifierValidationError,
};

async function listCoworkAttachmentEntries(
  workspaceId: string,
): Promise<CoreWorkspaceAttachmentEntry[]> {
  const entries: CoreWorkspaceAttachmentEntry[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const page: CoreWorkspaceItemListResult =
      await listCoworkAttachmentsInDaemon({
        workspaceId,
        worktreeId: null,
        kinds: ['attachment'],
        cursor,
        limit: CORE_WORKSPACE_ITEM_LIST_MAX_LIMIT,
      });
    for (const item of page.items) {
      if (seen.has(item.itemId)) continue;
      seen.add(item.itemId);
      entries.push({
        name: item.title,
        sizeBytes: item.sizeBytes ?? 0,
        createdAt: item.createdAt,
      });
    }
    cursor = page.nextCursor;
  } while (cursor !== null);
  return entries;
}

function createDesktopWorkspaceAttachmentsHost(): CoreWorkspaceAttachmentsHost {
  return {
    supportsDelete(scope) {
      return (
        workflowAttachmentScopeId(scope) === null &&
        draftAttachmentDir(scope) !== null
      );
    },
    async deleteEntry(scope, name) {
      const dir = draftAttachmentDir(scope);
      return dir !== null && deleteChatDraftAttachment(dir, name);
    },
    storeKey(scope) {
      const dir = attachmentStoreDir(scope);
      if (dir === null && isDraftAttachmentScope(scope)) return null;
      if (dir === null)
        throw new Error('This scope has no attachments folder.');
      return dir;
    },
    async list(scope) {
      const workflowScopeId = workflowAttachmentScopeId(scope);
      if (workflowScopeId !== null)
        return runWithWorkflowScopeAccess(
          { projectId: scope.workspaceId, worktreeId: workflowScopeId },
          () => getWorkflowAttachmentStore().list(workflowScopeId),
        );
      const dir = attachmentStoreDir(scope);
      if (dir === null) return [];
      if (isDraftAttachmentScope(scope)) return listChatDraftAttachments(dir);
      if (scope.worktreeId === null) {
        if (isBotProjectId(scope.workspaceId)) {
          const items = await listWorkEntryAttachments(scope.workspaceId);
          return items.map(({ filename, sizeBytes, createdAt }) => ({
            name: filename,
            sizeBytes,
            createdAt,
          }));
        }
        return listCoworkAttachmentEntries(scope.workspaceId);
      }
      const items = await listAttachmentsInDir(dir);
      return items.map(({ filename, sizeBytes, createdAt }) => ({
        name: filename,
        sizeBytes,
        createdAt,
      }));
    },
    async importSource(scope, source) {
      const targetWorkflowScopeId = workflowAttachmentScopeId(scope);
      if (targetWorkflowScopeId !== null)
        await assertWorkflowChatScopeAccess(
          scope.workspaceId,
          targetWorkflowScopeId,
        );
      if (source.kind === 'item') {
        const sourceWorkflowScopeId = workflowAttachmentScopeId(source.scope);
        if (sourceWorkflowScopeId !== null) {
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
        if (isDraftAttachmentScope(source.scope)) {
          if (
            source.scope.workspaceId !== scope.workspaceId ||
            !(await checkedChatDraftAttachment(dir, source.name))
          )
            throw new UnknownAttachmentSourceError();
          return copyInto(scope, {
            kind: 'file',
            path: join(dir, source.name),
          });
        }
        const path = join(dir, source.name);
        if (source.scope.worktreeId !== null)
          await guardBotStorage(source.scope.workspaceId, [dir, path]);
        else await guardBotEntry(source.scope.workspaceId, [dir, path]);
        return copyInto(scope, { kind: 'file', path });
      }
      if (source.kind === 'inline') {
        return copyInto(scope, {
          kind: 'clipboard',
          item: { filename: source.filename, data: source.bytes },
        });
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
    async delete(scope, name) {
      if (scope.scopeClass === 'workEntry' && scope.worktreeId === null) {
        if (!isBotProjectId(scope.workspaceId)) {
          throw coworkAttachmentsServedByDaemon();
        }
        await deleteCoworkAttachment(scope.workspaceId, name);
        return;
      }
      const dir = attachmentStoreDir(scope);
      if (dir === null)
        throw new Error('This scope has no attachments folder.');
      const target = join(dir, name);
      if (!isPathInside(dir, target)) {
        throw new Error('Invalid attachment filename');
      }
      if (scope.worktreeId !== null)
        await guardBotEntry(scope.workspaceId, [dir, target]);
      await rm(target, { force: true });
    },
  };
}

export const desktopWorkspaceAttachmentsHost: CoreWorkspaceAttachmentsHost =
  createDesktopWorkspaceAttachmentsHost();

export function createCoreWorkspaceItemsAdapter(
  handlerOptions: Partial<CoreWorkspaceItemHandlerOptions>,
): CoreWorkspaceItemHandlers {
  const useDefaultHosts =
    handlerOptions.scopes === undefined &&
    handlerOptions.attachments === undefined;
  const handlers = createCoreWorkspaceItemHandlers({
    ...handlerOptions,
    scopes: handlerOptions.scopes ?? desktopWorkspaceItemScopeHost,
    attachments: handlerOptions.attachments ?? desktopWorkspaceAttachmentsHost,
  });
  if (useDefaultHosts)
    return withDaemonWorkspaceItems(handlers, desktopWorkspaceItemScopeHost);
  return handlers;
}

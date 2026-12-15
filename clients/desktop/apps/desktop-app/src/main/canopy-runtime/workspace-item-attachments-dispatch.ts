import { createHash, randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  CORE_WORKSPACE_ITEM_GRANTS,
  CORE_WORKSPACE_ITEM_IMPORT_INLINE_MAX_BYTES,
  CORE_WORKSPACE_ITEM_IMPORT_MAX_SOURCES,
  CORE_WORKSPACE_ITEM_LIST_MAX_LIMIT,
  type CanopyCallerDescriptor,
  type CoreWorkspaceItem,
  type CoreWorkspaceItemImportSource,
  type CoreWorkspaceItemListResult,
} from '@canopy/protocol/canopy-core';
import {
  encodeWorkspaceItemId,
  type CoreWorkspaceItemScope,
} from '@canopy/core-runtime/node/workspace/workspace-item-ids';
import {
  type ClipboardAttachmentData,
  type DiscardDraftAttachmentsResponse,
  type WorkspaceAttachmentItem,
} from '@canopy/desktop-shared/types';
import { assertWritableScope } from '../lib/read-only-scope';
import { validateId } from '../lib/validation';
import { isWorkEntryWorkspace } from '../lib/workspace-registry';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getWorkflowAttachmentStore } from '../pipeline-editor/workflow-attachments';
import {
  attachmentHostPath,
  createAttachmentImportCall,
  isDraftAttachmentWorkspace,
  runAttachmentImportCall,
  workflowAttachmentScopeId,
  type AttachmentImportInput,
} from './core-workspace-items-adapter';
import { isDaemonRoutableCaller } from './daemon-routable-caller';
import {
  isDaemonRoutableAttachmentScope,
  selectDaemonWorkspaceItems,
} from './daemon-workspace-items-route';
import type { DesktopCanopyDispatcher } from './desktop-runtime';
import { preserveRuntimeCauseError } from './runtime-cause-error';

/*
 * The `core.workspace.item.*` projection shared by the attachment IPC
 * channels and the Portal attachment list. Each call adds only the grant its
 * operation requires; results map back to the legacy payloads, with host
 * paths projected by the desktop host adapter.
 */

export type WorkspaceItemsDispatcher = Pick<
  DesktopCanopyDispatcher,
  'query' | 'instruction'
>;

/**
 * The `workspace-items:*` channels keep a Cowork or App Advisor workspace's
 * attachments at workspace level whatever worktree the request names.
 */
export function workspaceItemsChannelScope(
  projectId: string,
  worktreeId: string,
): CoreWorkspaceItemScope {
  return {
    workspaceId: projectId,
    worktreeId:
      isWorkEntryWorkspace(projectId) || isDraftAttachmentWorkspace(projectId)
        ? null
        : worktreeId,
  };
}

/**
 * A workflow assistant scope's item title is its opaque blob name; the legacy
 * payload shows the sealed original file name, opened in memory only.
 */
async function legacyFilename(
  scope: CoreWorkspaceItemScope,
  item: CoreWorkspaceItem,
): Promise<string> {
  const workflowScopeId = workflowAttachmentScopeId(scope);
  if (workflowScopeId === null) return item.title;
  const metadata = await getWorkflowAttachmentStore().readMetadata(
    workflowScopeId,
    item.title,
  );
  return metadata?.originalFilename ?? item.title;
}

async function toLegacyAttachment(
  scope: CoreWorkspaceItemScope,
  item: CoreWorkspaceItem,
): Promise<WorkspaceAttachmentItem> {
  return {
    filename: await legacyFilename(scope, item),
    absolutePath: attachmentHostPath(scope, item.title),
    sizeBytes: item.sizeBytes ?? 0,
    createdAt: item.createdAt,
  };
}

/**
 * Maximum cumulative raw payload bytes sent in a single inline
 * `core.workspace.item.import` RPC. Capping at 4 MiB raw (~5.33 MiB base64
 * plus envelope) keeps every batch inside a single 8 MiB transport frame and
 * bounds peak memory in Electron main for large multi-file drops.
 */
const INLINE_IMPORT_BATCH_MAX_RAW_BYTES =
  CORE_WORKSPACE_ITEM_IMPORT_INLINE_MAX_BYTES;

/**
 * Inspect import inputs without reading file contents and group them into
 * batches bounded by both `CORE_WORKSPACE_ITEM_IMPORT_MAX_SOURCES` and
 * `INLINE_IMPORT_BATCH_MAX_RAW_BYTES`. Returns `null` if any input is missing,
 * not a regular file, or exceeds `CORE_WORKSPACE_ITEM_IMPORT_INLINE_MAX_BYTES`,
 * so the caller falls back to in-process host handles with legacy errno messages.
 */
async function planInlineImportBatches(
  inputs: readonly AttachmentImportInput[],
): Promise<AttachmentImportInput[][] | null> {
  const batches: AttachmentImportInput[][] = [];
  let currentBatch: AttachmentImportInput[] = [];
  let currentBytes = 0;

  for (const input of inputs) {
    let sizeBytes: number;
    if (input.kind === 'clipboard') {
      sizeBytes = input.item.data.byteLength;
      if (sizeBytes > CORE_WORKSPACE_ITEM_IMPORT_INLINE_MAX_BYTES) return null;
    } else {
      try {
        const info = await stat(input.path);
        if (
          !info.isFile() ||
          info.size > CORE_WORKSPACE_ITEM_IMPORT_INLINE_MAX_BYTES
        ) {
          return null;
        }
        sizeBytes = info.size;
      } catch {
        // Missing/unreadable sources fall back to the host-handle path so
        // legacy errno messages stay unchanged.
        return null;
      }
    }

    if (
      currentBatch.length > 0 &&
      (currentBatch.length >= CORE_WORKSPACE_ITEM_IMPORT_MAX_SOURCES ||
        currentBytes + sizeBytes > INLINE_IMPORT_BATCH_MAX_RAW_BYTES)
    ) {
      batches.push(currentBatch);
      currentBatch = [];
      currentBytes = 0;
    }
    currentBatch.push(input);
    currentBytes += sizeBytes;
  }

  if (currentBatch.length > 0) {
    batches.push(currentBatch);
  }
  return batches;
}

/**
 * Lazily read and base64-encode one planned batch of inline import sources.
 * Returns `null` if a file grew past the inline byte cap or became unreadable
 * between planning and read.
 */
async function readInlineImportBatch(
  batch: readonly AttachmentImportInput[],
): Promise<CoreWorkspaceItemImportSource[] | null> {
  const sources: CoreWorkspaceItemImportSource[] = [];
  let batchRawBytes = 0;
  for (const input of batch) {
    if (input.kind === 'clipboard') {
      const bytes = Buffer.from(input.item.data);
      if (bytes.byteLength > CORE_WORKSPACE_ITEM_IMPORT_INLINE_MAX_BYTES)
        return null;
      batchRawBytes += bytes.byteLength;
      if (
        sources.length > 0 &&
        batchRawBytes > INLINE_IMPORT_BATCH_MAX_RAW_BYTES
      ) {
        return null;
      }
      sources.push({
        kind: 'inline',
        filename: input.item.filename || 'clipboard',
        dataBase64: bytes.toString('base64'),
      });
      continue;
    }
    try {
      const bytes = await readFile(input.path);
      if (bytes.byteLength > CORE_WORKSPACE_ITEM_IMPORT_INLINE_MAX_BYTES)
        return null;
      batchRawBytes += bytes.byteLength;
      if (
        sources.length > 0 &&
        batchRawBytes > INLINE_IMPORT_BATCH_MAX_RAW_BYTES
      ) {
        return null;
      }
      sources.push({
        kind: 'inline',
        filename: basename(input.path) || 'attachment',
        dataBase64: bytes.toString('base64'),
      });
    } catch {
      return null;
    }
  }
  return sources;
}

/**
 * One import: its identity (scope, file paths, clipboard names and bytes) and
 * its sends in order, each as its params digest and key.
 */
type ImportAttempt = [id: string, sends: [digest: string, key: string][]];

/**
 * Inline imports a refused send interrupted. A retry of the same whole import
 * claims one attempt and resends each batch under the key that attempt used at
 * the same position, so the daemon replays what landed instead of importing
 * copies, and two imports never share a key (CAN-9913).
 */
const interruptedImports: ImportAttempt[] = [];

const sha256 = (data: string | Uint8Array): string =>
  createHash('sha256').update(data).digest('hex');

async function importViaHostHandles(
  dispatcher: WorkspaceItemsDispatcher,
  caller: CanopyCallerDescriptor,
  scope: CoreWorkspaceItemScope,
  inputs: readonly AttachmentImportInput[],
  imported: WorkspaceAttachmentItem[],
): Promise<WorkspaceAttachmentItem[]> {
  const call = createAttachmentImportCall(inputs);
  for (
    let start = 0;
    start < call.handles.length;
    start += CORE_WORKSPACE_ITEM_IMPORT_MAX_SOURCES
  ) {
    const handles = call.handles.slice(
      start,
      start + CORE_WORKSPACE_ITEM_IMPORT_MAX_SOURCES,
    );
    const { outcomes } = await preserveRuntimeCauseError(
      runAttachmentImportCall(call, () =>
        dispatcher.instruction(
          'core.workspace.item.import',
          {
            workspaceId: scope.workspaceId,
            worktreeId: scope.worktreeId,
            kind: 'attachment',
            sources: handles.map((handle) => ({
              kind: 'host' as const,
              handle,
            })),
          },
          {
            caller: { ...caller, grants: [CORE_WORKSPACE_ITEM_GRANTS.write] },
            metadata: { idempotencyKey: randomUUID() },
          },
        ),
      ),
    );
    for (const [index, outcome] of outcomes.entries()) {
      if (outcome.status === 'imported')
        imported.push(await toLegacyAttachment(scope, outcome.item));
      else if (outcome.status === 'failed') {
        const cause = call.failures.get(handles[index]);
        throw cause instanceof Error ? cause : new Error(outcome.error.message);
      }
    }
  }
  return imported;
}

/**
 * Import files, then clipboard items, through `core.workspace.item.import`.
 * The first failed source rethrows its original host error, as the channels
 * always have; later sources are not attempted.
 */
export async function importAttachmentsForIpc(
  dispatcher: WorkspaceItemsDispatcher,
  caller: CanopyCallerDescriptor,
  request: {
    scope: CoreWorkspaceItemScope;
    filePaths: readonly string[];
    clipboardItems: readonly ClipboardAttachmentData[];
  },
): Promise<WorkspaceAttachmentItem[]> {
  const { scope } = request;
  const inputs: AttachmentImportInput[] = [
    ...request.filePaths.map(
      (path): AttachmentImportInput => ({
        kind: 'file',
        path,
      }),
    ),
    ...request.clipboardItems.map(
      (item): AttachmentImportInput => ({
        kind: 'clipboard',
        item,
      }),
    ),
  ];
  const plannedBatches =
    isDaemonRoutableCaller(caller) &&
    selectDaemonWorkspaceItems() &&
    isDaemonRoutableAttachmentScope(scope)
      ? await planInlineImportBatches(inputs)
      : null;
  if (plannedBatches !== null) {
    const imported: WorkspaceAttachmentItem[] = [];
    const id = sha256(
      JSON.stringify([
        scope,
        request.filePaths,
        request.clipboardItems.map((item) => [
          item.filename,
          sha256(item.data),
        ]),
      ]),
    );
    // Claimed before any await, so concurrent same imports take one each.
    const kept = interruptedImports.findIndex((attempt) => attempt[0] === id);
    const sends = kept < 0 ? [] : interruptedImports.splice(kept, 1)[0][1];
    let send = 0;
    for (let batchIndex = 0; batchIndex < plannedBatches.length; batchIndex++) {
      let sources: CoreWorkspaceItemImportSource[] | null =
        await readInlineImportBatch(plannedBatches[batchIndex]);
      if (sources === null) {
        return importViaHostHandles(
          dispatcher,
          caller,
          scope,
          plannedBatches.slice(batchIndex).flat(),
          imported,
        );
      }
      while (sources.length > 0) {
        const params = {
          workspaceId: scope.workspaceId,
          worktreeId: scope.worktreeId,
          kind: 'attachment' as const,
          sources,
        };
        const digest = sha256(JSON.stringify(params));
        const idempotencyKey =
          sends[send]?.[0] === digest ? sends[send][1] : randomUUID();
        sends[send++] = [digest, idempotencyKey];
        const { outcomes } = await preserveRuntimeCauseError(
          dispatcher.instruction('core.workspace.item.import', params, {
            caller: { ...caller, grants: [CORE_WORKSPACE_ITEM_GRANTS.write] },
            metadata: { idempotencyKey },
          }),
        ).catch((error: unknown) => {
          // A refused key is free and a committed one replays, so the whole
          // attempt, including keys past this send, stays safe to reuse.
          if (interruptedImports.push([id, sends]) > 32)
            interruptedImports.shift();
          throw error;
        });
        // A replayed or aborted batch can stop early: send the rest under
        // a new key rather than report success without them.
        const rest: number = outcomes.findIndex(
          (outcome) => outcome.status === 'notAttempted',
        );
        if (rest === 0) throw new Error('No attachment was imported.');
        for (const outcome of outcomes) {
          if (outcome.status === 'imported')
            imported.push(await toLegacyAttachment(scope, outcome.item));
          else if (outcome.status === 'failed')
            throw new Error(outcome.error.message);
        }
        sources = rest < 0 ? [] : sources.slice(rest);
      }
    }
    return imported;
  }
  return importViaHostHandles(dispatcher, caller, scope, inputs, []);
}

/**
 * `workspace-items:list-attachments` and the Portal list through
 * `core.workspace.item.list`.
 */
export async function listAttachmentsForIpc(
  dispatcher: WorkspaceItemsDispatcher,
  caller: CanopyCallerDescriptor,
  projectId: unknown,
  worktreeId: unknown,
): Promise<WorkspaceAttachmentItem[]> {
  // Validate before dispatch: a rejected params schema would replace the
  // legacy identifier messages.
  validateId(projectId, 'projectId');
  validateId(worktreeId, 'worktreeId');
  const scope = workspaceItemsChannelScope(projectId, worktreeId);
  const attachments: WorkspaceAttachmentItem[] = [];
  for await (const item of listAttachmentItems(dispatcher, caller, scope)) {
    attachments.push(await toLegacyAttachment(scope, item));
  }
  return attachments;
}

async function* listAttachmentItems(
  dispatcher: WorkspaceItemsDispatcher,
  caller: CanopyCallerDescriptor,
  scope: CoreWorkspaceItemScope,
): AsyncGenerator<CoreWorkspaceItem> {
  // Offset pages shift when the store changes between them; the legacy
  // single read never repeated a file.
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const page: CoreWorkspaceItemListResult = await preserveRuntimeCauseError(
      dispatcher.query(
        'core.workspace.item.list',
        {
          workspaceId: scope.workspaceId,
          worktreeId: scope.worktreeId,
          kinds: ['attachment'],
          cursor,
          limit: CORE_WORKSPACE_ITEM_LIST_MAX_LIMIT,
        },
        {
          caller: { ...caller, grants: [CORE_WORKSPACE_ITEM_GRANTS.read] },
        },
      ),
    );
    for (const item of page.items) {
      if (seen.has(item.itemId)) continue;
      seen.add(item.itemId);
      yield item;
    }
    cursor = page.nextCursor;
  } while (cursor !== null);
}

export async function discardDraftAttachmentsForIpc(
  dispatcher: WorkspaceItemsDispatcher,
  caller: CanopyCallerDescriptor,
  scope: CoreWorkspaceItemScope,
  filenames: readonly string[] | undefined,
): Promise<DiscardDraftAttachmentsResponse> {
  const targets: { itemId: string; name: string }[] = [];
  if (filenames === undefined) {
    for await (const { itemId, title } of listAttachmentItems(
      dispatcher,
      caller,
      scope,
    )) {
      targets.push({ itemId, name: title });
    }
  } else {
    for (const name of new Set(filenames)) {
      const itemId = encodeWorkspaceItemId({
        ...scope,
        kind: 'attachment',
        name,
      });
      if (!itemId) throw new Error('Invalid draft attachment item ID');
      targets.push({ itemId, name });
    }
  }
  const discarded: string[] = [];
  const failed: string[] = [];
  for (const { itemId, name } of targets) {
    try {
      await dispatcher.instruction(
        'core.workspace.item.delete',
        { itemId, expectedRevision: 0 },
        {
          caller: { ...caller, grants: [CORE_WORKSPACE_ITEM_GRANTS.write] },
          metadata: { idempotencyKey: randomUUID() },
        },
      );
      discarded.push(name);
    } catch (error) {
      if (
        error instanceof CanopyOperationError &&
        error.payload.code === 'core.workspace.item.notFound'
      ) {
        discarded.push(name);
      } else {
        logMainProcessWarn('Could not discard a chat draft attachment', error);
        failed.push(name);
      }
    }
  }
  return { discarded, failed };
}

/**
 * `workspace-items:delete-attachment` through `core.workspace.item.delete`.
 * Treats a missing attachment (`core.workspace.item.notFound`) as success,
 * matching the idempotent legacy `rm({ force: true })` channel semantics.
 */
export async function deleteAttachmentForIpc(
  dispatcher: WorkspaceItemsDispatcher,
  caller: CanopyCallerDescriptor,
  projectId: unknown,
  worktreeId: unknown,
  filename: unknown,
): Promise<void> {
  validateId(projectId, 'projectId');
  validateId(worktreeId, 'worktreeId');
  assertWritableScope(projectId);
  if (typeof filename !== 'string' || filename.trim().length === 0) {
    throw new Error('Invalid attachment filename');
  }
  const scope = workspaceItemsChannelScope(projectId, worktreeId);
  const itemId = encodeWorkspaceItemId({
    kind: 'attachment',
    workspaceId: scope.workspaceId,
    worktreeId: scope.worktreeId,
    name: filename,
  });
  if (itemId === null) {
    throw new Error('Invalid attachment filename');
  }
  try {
    await preserveRuntimeCauseError(
      dispatcher.instruction(
        'core.workspace.item.delete',
        { itemId, expectedRevision: 0 },
        {
          caller: { ...caller, grants: [CORE_WORKSPACE_ITEM_GRANTS.write] },
          metadata: { idempotencyKey: randomUUID() },
        },
      ),
    );
  } catch (error) {
    if (
      error instanceof CanopyOperationError &&
      error.payload.code === 'core.workspace.item.notFound'
    )
      return;
    throw error;
  }
}

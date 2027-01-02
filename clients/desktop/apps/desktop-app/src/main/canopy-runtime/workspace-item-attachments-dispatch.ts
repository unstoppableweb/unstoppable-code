import { createHash, randomUUID } from 'node:crypto';
import {
  access,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  coworkAttachmentsDirectoryPaths,
  resolveCoworkWorkspaceRoot,
} from '@canopy/core-runtime/node/workspace/cowork-attachments';
import { CoworkFolderMissingError } from '@canopy/core-runtime/node/workspace/cowork-folder';
import { readCoworkMigrationWorkspaceId } from '@canopy/core-runtime/node/workspace/cowork-migration-lookup';
import {
  CORE_WORKSPACE_ITEM_GRANTS,
  CORE_WORKSPACE_ITEM_IMPORT_INLINE_MAX_BYTES,
  CORE_WORKSPACE_ITEM_IMPORT_MAX_SOURCES,
  CORE_WORKSPACE_ITEM_LIST_MAX_LIMIT,
  CoworkFolderMissingSchema,
  type CanopyCallerDescriptor,
  type CoreWorkspaceItem,
  type CoreWorkspaceItemImportParams,
  type CoreWorkspaceItemImportResult,
  type CoreWorkspaceItemImportSource,
  type CoreWorkspaceItemListResult,
  type CoreWorkspaceItemSourceError,
} from '@canopy/protocol/canopy-core';
import {
  isBotProjectId,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  encodeWorkspaceItemId,
  type CoreWorkspaceItemScope,
} from '@canopy/core-runtime/node/workspace/workspace-item-ids';
import { BRAND } from '@canopy/brand/current';
import {
  CHAT_DRAFT_ATTACHMENT_SCOPE_PREFIX,
  encodeChatDraftAttachmentScope,
} from '@canopy/desktop-shared/lib/chat-draft-attachment-scope';
import {
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
  type ClipboardAttachmentData,
  type DiscardDraftAttachmentsResponse,
  type WorkspaceAttachmentItem,
} from '@canopy/desktop-shared/types';
import { writeChatDraftAttachment } from '../lib/chat-draft-attachment-files';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import { refuseForOtherProject } from '../lib/other-project-refusal';
import {
  getChatDraftAttachmentsDir,
  getChatDraftAttachmentsRoot,
  getDataDir,
  isAppManagedChatWorkspace,
} from '../lib/paths';
import { assertWritableScope } from '../lib/read-only-scope';
import {
  withRegularAttachmentSource,
  writeStagedOrPromotedAttachment,
} from '../lib/standalone-workspace-files';
import { validateId } from '../lib/validation';
import { isWorkEntryWorkspace } from '../lib/workspace-registry';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getWorkflowAttachmentStore } from '../pipeline-editor/workflow-attachments';
import {
  attachmentHostPath,
  attachmentStoreDir,
  createAttachmentImportCall,
  isDraftAttachmentWorkspace,
  resolveStagedAttachmentRef,
  runAttachmentImportCall,
  UnknownAttachmentSourceError,
  workflowAttachmentScopeId,
  type AttachmentImportInput,
} from './core-workspace-items-adapter';
import { isDaemonRoutableCaller } from './daemon-routable-caller';
import {
  coworkAttachmentWriteDenied,
  isCoworkAttachmentScope,
  isCoworkAttachmentWriteCaller,
  isDaemonRoutableAttachmentScope,
  runWithEphemeralCoworkStage,
  selectDaemonWorkspaceItems,
} from './daemon-workspace-items-route';
import type { DesktopCanopyDispatcher } from './desktop-runtime';
import { refusal } from './workspace-item-notes-dispatch';
import { preserveRuntimeCauseError } from './runtime-cause-error';

export type WorkspaceItemsDispatcher = Pick<
  DesktopCanopyDispatcher,
  'query' | 'instruction'
>;

export function workspaceItemsChannelScope(
  projectId: string,
  worktreeId: string,
): CoreWorkspaceItemScope {
  const resolvedId = resolveCoworkWorkspaceId(projectId);
  return {
    workspaceId: projectId,
    worktreeId:
      isWorkEntryWorkspace(projectId) ||
      isWorkEntryWorkspace(resolvedId) ||
      isDraftAttachmentWorkspace(projectId)
        ? null
        : worktreeId,
  };
}

interface ResolvedCoworkAttachmentBinding {
  readonly workspaceId: string;
  readonly externalRoot: string | null;
  readonly attachmentsDir: string;
}

const inFlightCoworkBindingLookups = new Map<
  string,
  Promise<ResolvedCoworkAttachmentBinding | null>
>();

async function resolveCoworkAttachmentBindingUncached(
  dataRoot: string,
  projectId: string,
): Promise<ResolvedCoworkAttachmentBinding | null> {
  const mappedId = await readCoworkMigrationWorkspaceId(dataRoot, projectId);
  if (
    mappedId === SHARED_CONTAINER_VIEWER_PROJECT_ID ||
    mappedId === STANDALONE_CHAT_PROJECT_ID ||
    isBotProjectId(mappedId) ||
    isAppManagedChatWorkspace(mappedId)
  ) {
    return null;
  }
  const indexPath = join(dataRoot, 'workspaces', 'index.json');
  let hasIndex = false;
  try {
    await access(indexPath);
    hasIndex = true;
  } catch {
    hasIndex = false;
  }
  if (!hasIndex) {
    return null;
  }
  const resolved = await resolveCoworkWorkspaceRoot(
    dataRoot,
    projectId,
    hostPlatformOperatingSystem(),
  );
  if (resolved.kind !== 'cowork') {
    return null;
  }
  const paths = coworkAttachmentsDirectoryPaths(
    dataRoot,
    BRAND.storage.projectConfigDirNames[0],
    resolved.workspaceId,
    resolved.externalRoot,
  );
  return {
    workspaceId: resolved.workspaceId,
    externalRoot: resolved.externalRoot,
    attachmentsDir: paths.directory,
  };
}

async function resolveCoworkAttachmentBinding(
  projectId: string,
): Promise<ResolvedCoworkAttachmentBinding | null> {
  if (
    projectId === SHARED_CONTAINER_VIEWER_PROJECT_ID ||
    projectId === STANDALONE_CHAT_PROJECT_ID ||
    isBotProjectId(projectId) ||
    isAppManagedChatWorkspace(projectId)
  ) {
    return null;
  }
  const dataRoot = getDataDir();
  const lookupKey = `${dataRoot}\0${projectId}`;
  const existing = inFlightCoworkBindingLookups.get(lookupKey);
  if (existing !== undefined) {
    return existing;
  }
  const pending = resolveCoworkAttachmentBindingUncached(
    dataRoot,
    projectId,
  ).finally(() => {
    if (inFlightCoworkBindingLookups.get(lookupKey) === pending) {
      inFlightCoworkBindingLookups.delete(lookupKey);
    }
  });
  inFlightCoworkBindingLookups.set(lookupKey, pending);
  return pending;
}

export async function resolveWorkspaceItemsChannelScope(
  projectId: string,
  worktreeId: string,
): Promise<CoreWorkspaceItemScope> {
  const coworkBinding = await resolveCoworkAttachmentBinding(projectId);
  if (coworkBinding !== null) {
    return { workspaceId: coworkBinding.workspaceId, worktreeId: null };
  }
  return workspaceItemsChannelScope(projectId, worktreeId);
}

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
  coworkBinding?: ResolvedCoworkAttachmentBinding | null,
): Promise<WorkspaceAttachmentItem> {
  return {
    filename: await legacyFilename(scope, item),
    absolutePath:
      coworkBinding !== undefined && coworkBinding !== null
        ? join(coworkBinding.attachmentsDir, item.title)
        : attachmentHostPath(scope, item.title),
    sizeBytes: item.sizeBytes ?? 0,
    createdAt: item.createdAt,
  };
}

const INLINE_IMPORT_BATCH_MAX_RAW_BYTES =
  CORE_WORKSPACE_ITEM_IMPORT_INLINE_MAX_BYTES;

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

type ImportAttempt = [id: string, sends: [digest: string, key: string][]];

const interruptedImports: ImportAttempt[] = [];

const sha256 = (data: string | Uint8Array): string =>
  createHash('sha256').update(data).digest('hex');

interface PendingEphemeralStage {
  readonly stageDir: string;
  readonly markerPath: string;
  readonly draftScopeId: string;
  readonly itemId: string;
}

type CoworkImportSlot =
  | {
      readonly kind: 'completed';
      readonly inputStart: number;
      readonly receipts: readonly WorkspaceAttachmentItem[];
      readonly resumeInput: number;
    }
  | {
      readonly kind: 'pending';
      readonly inputStart: number;
      readonly inputEnd: number;
      readonly key: string;
      readonly params: CoreWorkspaceItemImportParams;
      readonly stage?: PendingEphemeralStage;
    };

interface CoworkImportAttempt {
  readonly id: string;
  readonly createdAtMs: number;
  slots: CoworkImportSlot[];
  timer?: ReturnType<typeof setTimeout>;
}

const EPHEMERAL_STAGE_TTL_MS = 10 * 60 * 1000;
const EPHEMERAL_STAGE_PREFIX = 'ephemeral-stage-';
const MARKER_SUFFIX = '.json';

const interruptedCoworkImports: CoworkImportAttempt[] = [];

const ownedEphemeralStageDirs = new Set<string>();

function coworkImportStagingRoot(): string {
  return join(getDataDir(), 'cowork-import-staging');
}

async function releaseEphemeralStage(
  stage: PendingEphemeralStage,
): Promise<void> {
  await rm(stage.stageDir, { recursive: true, force: true }).catch(
    () => undefined,
  );
  await rm(stage.markerPath, { force: true }).catch(() => undefined);
  ownedEphemeralStageDirs.delete(resolve(stage.stageDir));
}

async function releaseAttemptStages(
  attempt: CoworkImportAttempt,
): Promise<void> {
  clearAttemptTimer(attempt);
  for (const slot of attempt.slots) {
    if (slot.kind === 'pending' && slot.stage !== undefined)
      await releaseEphemeralStage(slot.stage);
  }
}

function clearAttemptTimer(attempt: CoworkImportAttempt): void {
  if (attempt.timer !== undefined) {
    clearTimeout(attempt.timer);
    attempt.timer = undefined;
  }
}

function pruneExpiredInterruptedImports(): void {
  const cutoff = Date.now() - EPHEMERAL_STAGE_TTL_MS;
  for (
    let index = interruptedCoworkImports.length - 1;
    index >= 0;
    index -= 1
  ) {
    if (interruptedCoworkImports[index].createdAtMs < cutoff) {
      const [expired] = interruptedCoworkImports.splice(index, 1);
      void releaseAttemptStages(expired);
    }
  }
}

function recordInterruptedCoworkImport(attempt: CoworkImportAttempt): void {
  clearAttemptTimer(attempt);
  if (attempt.slots.length === 0) return;
  const timer = setTimeout(() => {
    const index = interruptedCoworkImports.indexOf(attempt);
    if (index >= 0) interruptedCoworkImports.splice(index, 1);
    void releaseAttemptStages(attempt);
  }, EPHEMERAL_STAGE_TTL_MS);
  timer.unref?.();
  attempt.timer = timer;
  if (!interruptedCoworkImports.includes(attempt))
    interruptedCoworkImports.push(attempt);
  while (interruptedCoworkImports.length > 32) {
    const evicted = interruptedCoworkImports.shift();
    if (evicted) void releaseAttemptStages(evicted);
  }
}

export async function cleanupOrphanedEphemeralCoworkStages(
  draftRoot = getChatDraftAttachmentsRoot(),
  stagingRoot = coworkImportStagingRoot(),
): Promise<void> {
  let markers: string[];
  try {
    markers = await readdir(stagingRoot);
  } catch {
    return;
  }
  for (const marker of markers) {
    if (!marker.endsWith(MARKER_SUFFIX)) continue;
    const stageChatId = marker.slice(0, -MARKER_SUFFIX.length);
    const markerPath = join(stagingRoot, marker);
    let workspaceId: unknown;
    try {
      const parsed: unknown = JSON.parse(await readFile(markerPath, 'utf8'));
      workspaceId =
        typeof parsed === 'object' && parsed !== null
          ? Reflect.get(parsed, 'workspaceId')
          : undefined;
    } catch {
      continue;
    }
    if (
      !stageChatId.startsWith(EPHEMERAL_STAGE_PREFIX) ||
      encodeChatDraftAttachmentScope(stageChatId) === null ||
      typeof workspaceId !== 'string' ||
      encodeChatDraftAttachmentScope(workspaceId) === null
    ) {
      await rm(markerPath, { force: true }).catch(() => undefined);
      continue;
    }
    const stageDir = join(draftRoot, workspaceId, stageChatId);
    if (ownedEphemeralStageDirs.has(resolve(stageDir))) continue;
    await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
    await rm(markerPath, { force: true }).catch(() => undefined);
  }
}

function isPreDispatchUnavailable(error: unknown): boolean {
  if (
    !(error instanceof CanopyOperationError) ||
    error.payload.kind !== 'unavailable'
  ) {
    return false;
  }
  const details = error.payload.details;
  return (
    typeof details === 'object' &&
    details !== null &&
    typeof Reflect.get(details, 'reason') === 'string'
  );
}

function isAmbiguousCoworkImportError(error: unknown): boolean {
  if (!(error instanceof CanopyOperationError)) return false;
  if (isPreDispatchUnavailable(error)) return false;
  return (
    error.payload.kind === 'unavailable' ||
    error.payload.kind === 'deadline_exceeded' ||
    error.payload.kind === 'cancelled' ||
    error.payload.retry.kind === 'same_idempotency_key'
  );
}

function coworkSourceFailure(error: CoreWorkspaceItemSourceError): Error {
  const parsed = CoworkFolderMissingSchema.safeParse(error.details);
  if (parsed.success) return CoworkFolderMissingError.fromPayload(parsed.data);
  return new Error(error.message);
}

function runtimeCauseOf(error: unknown): unknown {
  return error instanceof CanopyOperationError &&
    error.runtimeCause instanceof Error
    ? error.runtimeCause
    : error;
}

async function stageLargeCoworkInput(
  scope: CoreWorkspaceItemScope,
  input: AttachmentImportInput,
): Promise<PendingEphemeralStage> {
  const stageChatId = `${EPHEMERAL_STAGE_PREFIX}${randomUUID().replace(/-/g, '')}`;
  const draftScopeId = encodeChatDraftAttachmentScope(stageChatId);
  if (!draftScopeId) {
    throw new Error('Could not allocate ephemeral attachment staging scope.');
  }
  const stageDir = getChatDraftAttachmentsDir(scope.workspaceId, stageChatId);
  const stagingRoot = coworkImportStagingRoot();
  const markerPath = join(stagingRoot, `${stageChatId}${MARKER_SUFFIX}`);
  const owned: PendingEphemeralStage = {
    stageDir,
    markerPath,
    draftScopeId,
    itemId: '',
  };
  ownedEphemeralStageDirs.add(resolve(stageDir));
  try {
    await mkdir(stagingRoot, { recursive: true });
    await writeFile(
      markerPath,
      JSON.stringify({ workspaceId: scope.workspaceId }),
      { flag: 'wx', mode: 0o600 },
    );
    const staged = await writeChatDraftAttachment(stageDir, (checked, names) =>
      input.kind === 'clipboard'
        ? writeStagedOrPromotedAttachment(
            checked,
            input.item.filename || 'clipboard',
            () => input.item.data,
            names,
          )
        : withRegularAttachmentSource(input.path, (read) =>
            writeStagedOrPromotedAttachment(
              checked,
              basename(input.path) || 'attachment',
              read,
              names,
            ),
          ),
    );
    const itemId = encodeWorkspaceItemId({
      workspaceId: scope.workspaceId,
      worktreeId: draftScopeId,
      kind: 'attachment',
      name: staged.filename,
    });
    if (!itemId) throw new Error('Invalid staged attachment item ID.');
    return { ...owned, itemId };
  } catch (error) {
    await releaseEphemeralStage(owned);
    throw error;
  }
}

async function sendCoworkImportSlot(
  dispatcher: WorkspaceItemsDispatcher,
  caller: CanopyCallerDescriptor,
  scope: CoreWorkspaceItemScope,
  attempt: CoworkImportAttempt,
  slot: Extract<CoworkImportSlot, { kind: 'pending' }>,
  replay: boolean,
  imported: WorkspaceAttachmentItem[],
  coworkBinding: ResolvedCoworkAttachmentBinding | null,
): Promise<number> {
  const index = attempt.slots.indexOf(slot);
  const settle = async (next: CoworkImportSlot | null): Promise<void> => {
    if (next === null) attempt.slots.splice(index);
    else attempt.slots[index] = next;
    if (slot.stage !== undefined) await releaseEphemeralStage(slot.stage);
  };
  const send = (): Promise<CoreWorkspaceItemImportResult> =>
    dispatcher.instruction('core.workspace.item.import', slot.params, {
      caller: { ...caller, grants: [CORE_WORKSPACE_ITEM_GRANTS.write] },
      metadata: { idempotencyKey: slot.key },
    });
  let result: CoreWorkspaceItemImportResult;
  try {
    result =
      slot.stage !== undefined
        ? await runWithEphemeralCoworkStage(slot.stage.draftScopeId, send)
        : await send();
  } catch (error) {
    const keep =
      isAmbiguousCoworkImportError(error) ||
      (replay && isPreDispatchUnavailable(error));
    if (!keep) await settle(null);
    throw runtimeCauseOf(error);
  }
  const { outcomes } = result;
  const rest = outcomes.findIndex((outcome) => outcome.status !== 'imported');
  const receipts: WorkspaceAttachmentItem[] = [];
  for (const outcome of outcomes) {
    if (outcome.status !== 'imported') break;
    receipts.push(await toLegacyAttachment(scope, outcome.item, coworkBinding));
  }
  imported.push(...receipts);
  const stoppedAt = rest < 0 ? outcomes.length : rest;
  const failed = rest >= 0 ? outcomes[rest] : undefined;
  if (receipts.length === 0 && failed?.status !== 'failed') {
    await settle(null);
    throw new Error('No attachment was imported.');
  }
  await settle(
    receipts.length === 0
      ? null
      : {
          kind: 'completed',
          inputStart: slot.inputStart,
          receipts,
          resumeInput: slot.inputStart + stoppedAt,
        },
  );
  if (failed?.status === 'failed') throw coworkSourceFailure(failed.error);
  return rest < 0 ? slot.inputEnd : slot.inputStart + stoppedAt;
}

async function importCoworkAttachmentsForIpc(
  dispatcher: WorkspaceItemsDispatcher,
  caller: CanopyCallerDescriptor,
  scope: CoreWorkspaceItemScope,
  inputs: readonly AttachmentImportInput[],
  request: {
    readonly filePaths: readonly string[];
    readonly clipboardItems: readonly ClipboardAttachmentData[];
  },
  coworkBinding: ResolvedCoworkAttachmentBinding | null,
): Promise<WorkspaceAttachmentItem[]> {
  if (!isCoworkAttachmentWriteCaller(caller)) {
    throw coworkAttachmentWriteDenied();
  }
  pruneExpiredInterruptedImports();

  const attemptId = sha256(
    JSON.stringify([
      scope,
      request.filePaths,
      request.clipboardItems.map((item) => [item.filename, sha256(item.data)]),
    ]),
  );
  const kept = interruptedCoworkImports.findIndex(
    (attempt) => attempt.id === attemptId,
  );
  const attempt: CoworkImportAttempt =
    kept >= 0
      ? interruptedCoworkImports.splice(kept, 1)[0]
      : { id: attemptId, createdAtMs: Date.now(), slots: [] };
  clearAttemptTimer(attempt);
  const imported: WorkspaceAttachmentItem[] = [];
  try {
    let nextInput = 0;
    for (const slot of [...attempt.slots]) {
      if (slot.kind === 'completed') {
        imported.push(...slot.receipts);
        nextInput = slot.resumeInput;
        continue;
      }
      nextInput = await sendCoworkImportSlot(
        dispatcher,
        caller,
        scope,
        attempt,
        slot,
        true,
        imported,
        coworkBinding,
      );
    }
    await importFreshCoworkInputs(
      dispatcher,
      caller,
      scope,
      inputs,
      nextInput,
      attempt,
      imported,
      coworkBinding,
    );
    await releaseAttemptStages(attempt);
    return imported;
  } catch (error) {
    recordInterruptedCoworkImport(attempt);
    throw error;
  } finally {
    if (!interruptedCoworkImports.includes(attempt))
      await releaseAttemptStages(attempt);
  }
}

async function importFreshCoworkInputs(
  dispatcher: WorkspaceItemsDispatcher,
  caller: CanopyCallerDescriptor,
  scope: CoreWorkspaceItemScope,
  inputs: readonly AttachmentImportInput[],
  start: number,
  attempt: CoworkImportAttempt,
  imported: WorkspaceAttachmentItem[],
  coworkBinding: ResolvedCoworkAttachmentBinding | null,
): Promise<void> {
  let pendingSources: CoreWorkspaceItemImportSource[] = [];
  let pendingStart = start;
  let pendingRawBytes = 0;

  const sendPending = async (
    sources: CoreWorkspaceItemImportSource[],
    inputStart: number,
    stage?: PendingEphemeralStage,
  ): Promise<void> => {
    let from = inputStart;
    let remaining = sources;
    while (remaining.length > 0) {
      const slot: CoworkImportSlot = {
        kind: 'pending',
        inputStart: from,
        inputEnd: from + remaining.length,
        key: randomUUID(),
        params: {
          workspaceId: scope.workspaceId,
          worktreeId: scope.worktreeId,
          kind: 'attachment',
          sources: remaining,
        },
        ...(stage !== undefined ? { stage } : {}),
      };
      attempt.slots.push(slot);
      const resume = await sendCoworkImportSlot(
        dispatcher,
        caller,
        scope,
        attempt,
        slot,
        false,
        imported,
        coworkBinding,
      );
      remaining = remaining.slice(resume - from);
      from = resume;
    }
  };

  const flushPending = async (): Promise<void> => {
    if (pendingSources.length === 0) return;
    const batch = pendingSources;
    const batchStart = pendingStart;
    pendingSources = [];
    pendingRawBytes = 0;
    await sendPending(batch, batchStart);
  };

  const sendLarge = async (
    input: AttachmentImportInput,
    index: number,
  ): Promise<void> => {
    await flushPending();
    const stage = await stageLargeCoworkInput(scope, input);
    await sendPending([{ kind: 'item', itemId: stage.itemId }], index, stage);
  };

  const queue = (
    source: CoreWorkspaceItemImportSource,
    index: number,
  ): void => {
    if (pendingSources.length === 0) pendingStart = index;
    pendingSources.push(source);
  };

  for (let index = start; index < inputs.length; index += 1) {
    const input = inputs[index];
    if (input.kind === 'clipboard') {
      const bytes = Buffer.from(input.item.data);
      if (bytes.byteLength > CORE_WORKSPACE_ITEM_IMPORT_INLINE_MAX_BYTES) {
        await sendLarge(input, index);
        continue;
      }
      if (
        pendingSources.length > 0 &&
        (pendingSources.length >= CORE_WORKSPACE_ITEM_IMPORT_MAX_SOURCES ||
          pendingRawBytes + bytes.byteLength >
            INLINE_IMPORT_BATCH_MAX_RAW_BYTES)
      ) {
        await flushPending();
      }
      queue(
        {
          kind: 'inline',
          filename: input.item.filename || 'clipboard',
          dataBase64: bytes.toString('base64'),
        },
        index,
      );
      pendingRawBytes += bytes.byteLength;
      continue;
    }

    let staged;
    try {
      staged = await resolveStagedAttachmentRef(input.path, scope.workspaceId);
    } catch (error) {
      await flushPending();
      throw error;
    }
    if (staged !== null) {
      if (!isDaemonRoutableCaller(caller)) {
        await flushPending();
        throw coworkAttachmentWriteDenied();
      }
      if (
        coworkBinding === null &&
        !isDraftAttachmentWorkspace(scope.workspaceId)
      ) {
        await flushPending();
        throw new UnknownAttachmentSourceError();
      }
      const itemId = encodeWorkspaceItemId({
        workspaceId: staged.workspaceId,
        worktreeId: staged.draftScopeId,
        kind: 'attachment',
        name: staged.filename,
      });
      if (!itemId) {
        await flushPending();
        throw new UnknownAttachmentSourceError();
      }
      if (pendingSources.length >= CORE_WORKSPACE_ITEM_IMPORT_MAX_SOURCES) {
        await flushPending();
      }
      queue({ kind: 'item', itemId }, index);
      continue;
    }

    let info;
    try {
      info = await stat(input.path);
    } catch (error) {
      await flushPending();
      throw error;
    }
    if (!info.isFile()) {
      await flushPending();
      throw new Error('Attachment is not a regular file');
    }
    if (info.size > CORE_WORKSPACE_ITEM_IMPORT_INLINE_MAX_BYTES) {
      await sendLarge(input, index);
      continue;
    }

    let bytes: Buffer;
    try {
      bytes = await readFile(input.path);
    } catch (error) {
      await flushPending();
      throw error;
    }
    if (bytes.byteLength > CORE_WORKSPACE_ITEM_IMPORT_INLINE_MAX_BYTES) {
      await sendLarge(input, index);
      continue;
    }
    if (
      pendingSources.length > 0 &&
      (pendingSources.length >= CORE_WORKSPACE_ITEM_IMPORT_MAX_SOURCES ||
        pendingRawBytes + bytes.byteLength > INLINE_IMPORT_BATCH_MAX_RAW_BYTES)
    ) {
      await flushPending();
    }
    queue(
      {
        kind: 'inline',
        filename: basename(input.path) || 'attachment',
        dataBase64: bytes.toString('base64'),
      },
      index,
    );
    pendingRawBytes += bytes.byteLength;
  }

  await flushPending();
}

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
    ...request.filePaths.map((path): AttachmentImportInput => ({
      kind: 'file',
      path,
    })),
    ...request.clipboardItems.map((item): AttachmentImportInput => ({
      kind: 'clipboard',
      item,
    })),
  ];
  const shouldCheckCoworkBinding =
    scope.worktreeId === null ||
    (!scope.worktreeId.startsWith(CHAT_DRAFT_ATTACHMENT_SCOPE_PREFIX) &&
      workflowAttachmentScopeId(scope) === null);
  const coworkBinding = shouldCheckCoworkBinding
    ? await resolveCoworkAttachmentBinding(scope.workspaceId)
    : null;
  const coworkScope: CoreWorkspaceItemScope =
    coworkBinding !== null
      ? { workspaceId: coworkBinding.workspaceId, worktreeId: null }
      : scope;
  if (coworkBinding !== null || isCoworkAttachmentScope(coworkScope)) {
    return importCoworkAttachmentsForIpc(
      dispatcher,
      caller,
      coworkScope,
      inputs,
      request,
      coworkBinding,
    );
  }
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
          if (interruptedImports.push([id, sends]) > 32)
            interruptedImports.shift();
          throw error;
        });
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

export async function listAttachmentsForIpc(
  dispatcher: WorkspaceItemsDispatcher,
  caller: CanopyCallerDescriptor,
  projectId: unknown,
  worktreeId: unknown,
): Promise<WorkspaceAttachmentItem[]> {
  validateId(projectId, 'projectId');
  validateId(worktreeId, 'worktreeId');
  const coworkBinding = await resolveCoworkAttachmentBinding(projectId);
  const scope: CoreWorkspaceItemScope =
    coworkBinding !== null
      ? { workspaceId: coworkBinding.workspaceId, worktreeId: null }
      : workspaceItemsChannelScope(projectId, worktreeId);
  const attachments: WorkspaceAttachmentItem[] = [];
  for await (const item of listAttachmentItems(dispatcher, caller, scope)) {
    attachments.push(await toLegacyAttachment(scope, item, coworkBinding));
  }
  return attachments;
}

async function* listAttachmentItems(
  dispatcher: WorkspaceItemsDispatcher,
  caller: CanopyCallerDescriptor,
  scope: CoreWorkspaceItemScope,
): AsyncGenerator<CoreWorkspaceItem> {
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

export async function deleteAttachmentForIpc(
  dispatcher: WorkspaceItemsDispatcher,
  caller: CanopyCallerDescriptor,
  projectId: unknown,
  worktreeId: unknown,
  filename: unknown,
  assertCanRemove?: () => void,
  shownPath?: string,
): Promise<void> {
  validateId(projectId, 'projectId');
  validateId(worktreeId, 'worktreeId');
  assertWritableScope(projectId);
  if (typeof filename !== 'string' || filename.trim().length === 0) {
    throw new Error('Invalid attachment filename');
  }
  const coworkBinding = await resolveCoworkAttachmentBinding(projectId);
  refuseForOtherProject(projectId, coworkBinding?.workspaceId);
  const scope: CoreWorkspaceItemScope =
    coworkBinding !== null
      ? { workspaceId: coworkBinding.workspaceId, worktreeId: null }
      : workspaceItemsChannelScope(projectId, worktreeId);
  const folder = coworkBinding?.attachmentsDir ?? attachmentStoreDir(scope);
  if (shownPath !== undefined && dirname(shownPath) !== folder)
    throw refusal(
      "Couldn't delete the file because the list has changed.",
      'Open the attachments again.',
    );
  const itemId = encodeWorkspaceItemId({
    kind: 'attachment',
    workspaceId: scope.workspaceId,
    worktreeId: scope.worktreeId,
    name: filename,
  });
  if (itemId === null) {
    throw new Error('Invalid attachment filename');
  }
  assertCanRemove?.();
  try {
    await dispatcher.instruction(
      'core.workspace.item.delete',
      { itemId, expectedRevision: 0 },
      {
        caller: { ...caller, grants: [CORE_WORKSPACE_ITEM_GRANTS.write] },
        metadata: { idempotencyKey: randomUUID() },
      },
    );
  } catch (error) {
    if (
      error instanceof CanopyOperationError &&
      error.payload.code === 'core.workspace.item.notFound'
    )
      return;
    throw runtimeCauseOf(error);
  }
}

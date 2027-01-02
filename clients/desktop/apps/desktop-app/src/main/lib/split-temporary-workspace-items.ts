import { randomUUID } from 'node:crypto';
import { ChatStorageV2 } from './chat-storage-v2';
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  unlink,
} from 'node:fs/promises';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import { basename, dirname, join } from 'node:path';
import {
  WORKSPACE_ROOT_REPO_ID,
  type ArchivedChatEntry,
  type ArchivedChatsFile,
  type ChatTabsFile,
  type PersistedChatTab,
  type TrackedPlanData,
  type WorkspaceRepoData,
} from '@canopy/desktop-shared/types';
import type {
  ExecutionState,
  ExecutionSummary,
} from '@canopy/execution-engine/node/pipelines/executor/types';
import {
  listExecutionSummaries,
  loadExecutionState,
  saveExecutionState,
} from '@canopy/execution-engine/node/pipelines/executor/execution-state';
import { createElectronExecutionRuntime } from '../pipelines/execution-runtime';
import { relocateExecutionCheckout } from '../pipelines/execution-checkout-location';
import { notifyDurablePausedPipelinesChanged } from '../pipelines/paused-pipeline-cache-signal';
import { isChatTabsFile } from './chat-tabs-reader';
import { readChatArchiveMetadata } from './chat-archives';
import {
  resolveChatArchivesFilePath,
  resolveChatJournalFilePath,
  resolveChatTabsFilePath,
} from './resolve-worktree';
import { ChatStateV2Backend } from '../services/chat-state-v2-backend';
import {
  deleteTrackedPlan,
  deleteTrackedPlansForWorktree,
  installRestoredTrackedPlans,
  readTrackedPlansFileForIndex,
} from './plan-persistence';
import {
  getWorkspaceDir,
  getWorkspaceWorktreeRepoDir,
  getWorktreeAttachmentsDir,
} from './paths';
import { deleteExecutionArtifacts } from '../pipelines/worktree-cleanup';
import { settleAll } from '@canopy/desktop-shared/node/lib/detached-work';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { pathTailInFolder } from '@canopy/core-runtime/node/path-safety';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { CoreChatScopeSplitResultSchema } from '@canopy/protocol/canopy-core';
import type {
  ChatScopeSplitParams,
  ChatScopeSplitResult,
} from '../canopy-runtime/daemon-chat-scope-split-route';

let splitDirectoryFlushForTests:
  | ((dirPath: string) => Promise<void>)
  | undefined;

export function setSplitDirectoryFlushForTests(
  flush?: (dirPath: string) => Promise<void>,
): void {
  splitDirectoryFlushForTests = flush;
}

async function flushSplitDirectory(dirPath: string): Promise<void> {
  if (splitDirectoryFlushForTests) {
    await splitDirectoryFlushForTests(dirPath);
    return;
  }
  await flushDirectory(dirPath);
}

export interface SplitWorktreeRepoItems {
  chatTabs: PersistedChatTab[];
  fileTabs: PersistedChatTab[];
  archivedChats: ArchivedChatEntry[];
  executions: ExecutionSummary[];
  plans: TrackedPlanData[];
  attachmentNames?: string[];
}

export interface SplitWorktreeItemsAnalysis {
  perRepo: Map<string, SplitWorktreeRepoItems>;
  root: SplitWorktreeRepoItems;
}

function emptyRepoItems(): SplitWorktreeRepoItems {
  return {
    chatTabs: [],
    fileTabs: [],
    archivedChats: [],
    executions: [],
    plans: [],
    attachmentNames: [],
  };
}

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

async function readOptionalSplitStore<T>(
  read: () => Promise<T>,
  empty: T,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (isMissingFileError(error)) {
      return empty;
    }
    throw error;
  }
}

const NO_PLACE = { id: '', projectId: '', worktreeId: '', sourceRepoId: '' };
const planState = (plan: TrackedPlanData): string =>
  JSON.stringify({ ...plan, ...NO_PLACE });

const bytesAt = (path: string): Promise<Buffer | null> =>
  readOptionalSplitStore<Buffer | null>(() => readFile(path), null);

async function readDaemonSplitChatMetadata(
  workspaceId: string,
  worktreeId: string,
): Promise<{
  chatsFile: ChatTabsFile;
  archivesFile: ArchivedChatsFile;
  backend?: ChatStateV2Backend;
}> {
  const store = ChatStorageV2.fromLegacyPaths({
    tabs: resolveChatTabsFilePath(workspaceId, worktreeId),
    archives: resolveChatArchivesFilePath(workspaceId, worktreeId),
    journal: resolveChatJournalFilePath(workspaceId, worktreeId),
  });
  if ((await store.authority()) === 'v2') {
    const backend = new ChatStateV2Backend(store);
    const state = await backend.committedState({ chatIds: [] });
    return {
      chatsFile: state.tabsFile,
      archivesFile: state.archivesFile,
      backend,
    };
  }
  const [chatsFile, archivesFile] = await settleAll([
    readOptionalSplitStore(
      async () => {
        const raw = await readFile(
          resolveChatTabsFilePath(workspaceId, worktreeId),
          'utf8',
        );
        const parsed: unknown = JSON.parse(raw);
        if (!isChatTabsFile(parsed)) {
          throw new Error('Invalid chat tabs file.');
        }
        return parsed;
      },
      { version: 1, tabs: [], activeTabId: '' },
    ),
    readOptionalSplitStore(
      () => readChatArchiveMetadata(workspaceId, worktreeId),
      { version: 1, archived: [] },
    ),
  ]);
  return { chatsFile, archivesFile };
}

async function readSplitTrackedPlans(
  workspaceId: string,
  worktreeId: string,
): Promise<TrackedPlanData[]> {
  const file = await readOptionalSplitStore(
    () => readTrackedPlansFileForIndex(workspaceId, worktreeId),
    { version: 1, plans: [] },
  );
  return file.plans;
}

export async function flushSplitChatState(
  workspaceId: string,
  worktreeId: string,
): Promise<void> {
  const { getChatScopeSplitRoute } =
    await import('../canopy-runtime/daemon-chat-scope-split-route');
  await getChatScopeSplitRoute().flush({
    projectId: workspaceId,
    worktreeId,
  });
}

export function partitionSplitWorktreeItems(input: {
  repoIds: string[];
  repoCheckoutPathById: Map<string, string>;
  chatTabs: PersistedChatTab[];
  archivedChats: ArchivedChatEntry[];
  executions: ExecutionSummary[];
  plans: TrackedPlanData[];
  attachmentNames?: string[];
  attachmentsDir?: string;
  attachmentPathsByChatId?: ReadonlyMap<string, string[]>;
}): {
  perRepo: Map<string, SplitWorktreeRepoItems>;
  root: SplitWorktreeRepoItems;
} {
  const repoIdSet = new Set(input.repoIds);
  const perRepo = new Map<string, SplitWorktreeRepoItems>();
  for (const repoId of input.repoIds) {
    perRepo.set(repoId, emptyRepoItems());
  }
  const root = emptyRepoItems();
  const repoCheckoutEntries = Array.from(input.repoCheckoutPathById.entries());

  const tabOwner = (tab: PersistedChatTab): string | undefined => {
    if (tab.kind === 'file') {
      if (!tab.filePath) {
        return undefined;
      }
      for (const [repoId, checkoutPath] of repoCheckoutEntries) {
        if (pathTailInFolder(checkoutPath, tab.filePath) !== null) {
          return repoId;
        }
      }
      return undefined;
    }
    const repoId = tab.selectedRepoId;
    return repoId && repoId !== WORKSPACE_ROOT_REPO_ID && repoIdSet.has(repoId)
      ? repoId
      : undefined;
  };

  for (const tab of input.chatTabs) {
    const owner = tabOwner(tab);
    const bucket = owner ? (perRepo.get(owner) ?? root) : root;
    if (tab.kind === 'file') {
      bucket.fileTabs.push(tab);
    } else {
      bucket.chatTabs.push(tab);
    }
  }

  for (const entry of input.archivedChats) {
    const owner = tabOwner(entry.tab);
    const bucket = owner ? (perRepo.get(owner) ?? root) : root;
    bucket.archivedChats.push(entry);
  }

  const executionRepoById = new Map<string, string>();
  for (const execution of input.executions) {
    let owner: string | undefined;
    for (const [repoId, checkoutPath] of repoCheckoutEntries) {
      if (
        execution.cwd &&
        pathTailInFolder(checkoutPath, execution.cwd) !== null
      ) {
        owner = repoId;
        break;
      }
    }
    if (owner) {
      executionRepoById.set(execution.id, owner);
      perRepo.get(owner)?.executions.push(execution);
    } else {
      root.executions.push(execution);
    }
  }

  for (const plan of input.plans) {
    let owner: string | undefined;
    if (
      plan.sourceRepoId &&
      plan.sourceRepoId !== WORKSPACE_ROOT_REPO_ID &&
      repoIdSet.has(plan.sourceRepoId)
    ) {
      owner = plan.sourceRepoId;
    } else if (plan.sourceRepoId === undefined) {
      for (const executionId of plan.linkedExecutionIds) {
        const executionOwner = executionRepoById.get(executionId);
        if (executionOwner) {
          owner = executionOwner;
          break;
        }
      }
    }
    if (owner) {
      perRepo.get(owner)?.plans.push(plan);
    } else {
      root.plans.push(plan);
    }
  }

  if (input.attachmentsDir) {
    const buckets = [root, ...Array.from(perRepo.values())];
    const referencedPathsByBucket = new Map(
      buckets.map((bucket) => [
        bucket,
        new Set(
          [
            ...bucket.chatTabs,
            ...bucket.archivedChats.map((entry) => entry.tab),
          ].flatMap(
            (tab) =>
              input.attachmentPathsByChatId?.get(tab.id) ??
              chatAttachmentPaths(tab),
          ),
        ),
      ]),
    );
    for (const name of input.attachmentNames ?? []) {
      const sourcePath = join(input.attachmentsDir, name);
      const owners = buckets.filter((bucket) =>
        referencedPathsByBucket.get(bucket)?.has(sourcePath),
      );
      if (owners.length === 0) {
        root.attachmentNames?.push(name);
        continue;
      }
      for (const owner of owners) {
        owner.attachmentNames?.push(name);
      }
    }
  } else {
    root.attachmentNames?.push(...(input.attachmentNames ?? []));
  }

  return { perRepo, root };
}

function chatAttachmentPaths(tab: PersistedChatTab): string[] {
  const paths: string[] = [];
  if (tab.pendingRevertAttachmentPath) {
    paths.push(tab.pendingRevertAttachmentPath);
  }
  for (const message of tab.messages) {
    paths.push(...(message.attachmentPaths ?? []));
    for (const context of message.attachmentPromptContexts ?? []) {
      paths.push(context.attachmentPath);
    }
    for (const block of message.blocks) {
      if (block.type === 'revert_info' && block.attachmentPath) {
        paths.push(block.attachmentPath);
      }
    }
  }
  return paths;
}

export async function analyzeSplitWorktreeItems(
  workspaceId: string,
  worktreeId: string,
  repos: WorkspaceRepoData[],
): Promise<SplitWorktreeItemsAnalysis> {
  await flushSplitChatState(workspaceId, worktreeId);
  const repoIds = repos.map((repo) => repo.id);
  const repoCheckoutPathById = new Map(
    repoIds.map((repoId) => [
      repoId,
      getWorkspaceWorktreeRepoDir(workspaceId, worktreeId, repoId),
    ]),
  );

  const [
    { chatsFile, archivesFile, backend },
    plans,
    executions,
    attachmentNames,
  ] = await settleAll([
    readDaemonSplitChatMetadata(workspaceId, worktreeId),
    readSplitTrackedPlans(workspaceId, worktreeId),
    listWorktreeExecutionSummaries(workspaceId, worktreeId),
    listWorktreeAttachmentNames(workspaceId, worktreeId),
  ]);

  const attachmentPathsByChatId = new Map<string, string[]>();
  const allTabs = [
    ...chatsFile.tabs,
    ...archivesFile.archived.map((entry) => entry.tab),
  ];
  for (const tab of allTabs) {
    if (!tab.transcript) continue;
    const paths = tab.pendingRevertAttachmentPath
      ? [tab.pendingRevertAttachmentPath]
      : [];
    if (tab.kind !== 'file' && backend) {
      const loaded = await backend.committedState({
        chatIds: [tab.id],
        fullTranscript: true,
      });
      const loadedTab =
        loaded.tabsFile.tabs.find((candidate) => candidate.id === tab.id) ??
        loaded.archivesFile.archived.find((entry) => entry.tab.id === tab.id)
          ?.tab;
      for (const message of loadedTab?.messages ?? []) {
        paths.push(
          ...chatAttachmentPaths({
            ...tab,
            pendingRevertAttachmentPath: undefined,
            messages: [message],
          }),
        );
      }
    }
    attachmentPathsByChatId.set(tab.id, paths);
  }

  const { perRepo, root } = partitionSplitWorktreeItems({
    repoIds,
    repoCheckoutPathById,
    attachmentPathsByChatId,
    chatTabs: chatsFile.tabs,
    archivedChats: archivesFile.archived,
    executions,
    plans,
    attachmentNames,
    attachmentsDir: getWorktreeAttachmentsDir(workspaceId, worktreeId),
  });
  return { perRepo, root };
}

export async function hasSplitWorktreeStoredItems(
  workspaceId: string,
  worktreeId: string,
): Promise<boolean> {
  await flushSplitChatState(workspaceId, worktreeId);
  const [{ chatsFile, archivesFile }, plans, executions, attachmentNames] =
    await settleAll([
      readDaemonSplitChatMetadata(workspaceId, worktreeId),
      readSplitTrackedPlans(workspaceId, worktreeId),
      listWorktreeExecutionSummaries(workspaceId, worktreeId),
      listWorktreeAttachmentNames(workspaceId, worktreeId),
    ]);
  return (
    chatsFile.tabs.length > 0 ||
    (chatsFile.pendingQuestions?.length ?? 0) > 0 ||
    archivesFile.archived.length > 0 ||
    plans.length > 0 ||
    executions.length > 0 ||
    attachmentNames.length > 0
  );
}

export async function hasUsedSplitDestinationChats(
  workspaceId: string,
  worktreeId: string,
): Promise<boolean> {
  const { chatsFile, archivesFile } = await readDaemonSplitChatMetadata(
    workspaceId,
    worktreeId,
  );
  return (
    archivesFile.archived.length > 0 ||
    chatsFile.tabs.some(
      (tab) =>
        tab.kind !== 'file' &&
        (tab.transcript
          ? (tab.transcript.messageCount ??
            tab.transcript.committedMessageCount)
          : tab.messages.length) !== 0,
    )
  );
}

async function listWorktreeExecutionSummaries(
  workspaceId: string,
  worktreeId: string,
): Promise<ExecutionSummary[]> {
  const executionsDir = createElectronExecutionRuntime().executionsDir;
  const summaries = await listExecutionSummaries(executionsDir);
  return summaries.filter(
    (summary) =>
      summary.project_id === workspaceId && summary.worktree_id === worktreeId,
  );
}

async function listWorktreeAttachmentNames(
  workspaceId: string,
  worktreeId: string,
): Promise<string[]> {
  try {
    const entries = await readdir(
      getWorktreeAttachmentsDir(workspaceId, worktreeId),
      { withFileTypes: true },
    );
    return entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
  } catch (error) {
    if (isMissingFileError(error)) {
      return [];
    }
    throw error;
  }
}

export interface SplitItemsMigrationTarget {
  repoId: string;
  destinationWorkspaceId: string;
  destinationWorktreeId: string;
  oldCheckoutPath: string;
  newCheckoutPath: string;
}

export interface SplitItemsMigrationUndo {
  workspaceId: string;
  worktreeId: string;
  sourcePlans: TrackedPlanData[];
  writtenChatFiles: Array<{
    workspaceId: string;
    worktreeId: string;
    migratedIds: string[];
  }>;
  writtenArchiveFiles: Array<{
    workspaceId: string;
    worktreeId: string;
    migratedIds: string[];
  }>;
  writtenPlanFiles: Array<{
    workspaceId: string;
    worktreeId: string;
    migratedIds: string[];
  }>;
  writtenAttachmentFiles?: Array<{
    workspaceId: string;
    worktreeId: string;
    sourcePath: string;
    destinationPath: string;
  }>;
  sourceAttachmentMoves?: Array<{ sourcePath: string; backupPath: string }>;
  sourceAttachmentBackupDir?: string;
  daemonChatOwned?: boolean;
  daemonChatSplitRequestKey?: string;
  pendingDaemonSplit?: PendingDaemonSplitRecord;
  daemonChatSplit?: {
    recoveryLocation?: NonNullable<ChatScopeSplitResult['recoveryLocation']>;
    destinations: ChatScopeSplitResult['destinations'];
  };
}

function destinationItemKey(workspaceId: string, worktreeId: string): string {
  return `${workspaceId}\0${worktreeId}`;
}

export class SplitItemsTakenBackError extends Error {
  readonly migrationError: unknown;

  constructor(migrationError: unknown) {
    super(
      migrationError instanceof Error
        ? migrationError.message
        : String(migrationError),
    );
    this.name = 'SplitItemsTakenBackError';
    this.migrationError = migrationError;
  }
}

export class SplitItemsMigrationRollbackError extends Error {
  readonly migrationError: unknown;
  readonly rollbackError: unknown;
  readonly daemonSplitRequestKey?: string;

  constructor(
    migrationError: unknown,
    rollbackError: unknown,
    options?: { readonly daemonSplitRequestKey?: string },
  ) {
    const migrationMessage =
      migrationError instanceof Error
        ? migrationError.message
        : String(migrationError);
    const rollbackMessage =
      rollbackError instanceof Error
        ? rollbackError.message
        : String(rollbackError);
    super(
      `Split item migration failed (${migrationMessage}) and rollback could not restore the source data (${rollbackMessage}). Destination data was retained for recovery.`,
    );
    this.name = 'SplitItemsMigrationRollbackError';
    this.migrationError = migrationError;
    this.rollbackError = rollbackError;
    if (options?.daemonSplitRequestKey !== undefined) {
      this.daemonSplitRequestKey = options.daemonSplitRequestKey;
    }
  }
}

async function requireIdleSplitSource(
  projectId: string,
  worktreeId: string,
): Promise<void> {
  const { requireIdleChats } = await import('./adhoc-combine-chats');
  await requireIdleChats(projectId, worktreeId);
}

function isUncertainDaemonSplitError(error: unknown): boolean {
  if (error instanceof CanopyOutcomeUnknownError) return true;
  if (error instanceof CanopyOperationError) {
    const details = error.payload.details;
    const splitOutcome =
      typeof details === 'object' && details !== null && !Array.isArray(details)
        ? details.splitOutcome
        : undefined;
    if (splitOutcome === 'uncertain') return true;
    if (splitOutcome === 'compensated') return false;
    return (
      error.payload.kind === 'internal' ||
      error.payload.kind === 'unavailable' ||
      error.payload.kind === 'deadline_exceeded' ||
      error.payload.kind === 'cancelled'
    );
  }
  return false;
}

function isDefiniteDaemonSplitRefusal(error: unknown): boolean {
  if (!(error instanceof CanopyOperationError)) return false;
  const details = error.payload.details;
  const splitOutcome =
    typeof details === 'object' && details !== null && !Array.isArray(details)
      ? details.splitOutcome
      : undefined;
  return splitOutcome === 'compensated';
}

function pendingSplitUndoKey(splitKey: string): string {
  return `reconcile-undo:${splitKey}`;
}
function pendingSplitFinalizeKey(splitKey: string): string {
  return `finalize:${splitKey}`;
}

export interface PendingDaemonSplitReservation {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly createdAt: string;
}

export interface PendingDaemonSplitRecord {
  readonly version: 1;
  readonly source: { readonly projectId: string; readonly worktreeId: string };
  readonly idempotencyKey: string;
  readonly request: Omit<ChatScopeSplitParams, '_meta'>;
  readonly reservations: PendingDaemonSplitReservation[];
  readonly createdWorkspaceIds: string[];
  readonly writtenAttachmentPaths: Array<{
    readonly workspaceId: string;
    readonly worktreeId: string;
    readonly sourcePath: string;
    readonly destinationPath: string;
  }>;
  readonly writtenPlans: Array<{
    readonly workspaceId: string;
    readonly worktreeId: string;
    readonly migratedIds: string[];
  }>;
  reconciledSplitResult?: ChatScopeSplitResult;
  stage?: 'applied' | 'undoing' | 'committed' | 'finalizing';
  retainRecovery?: true;
  readonly createdAt: string;
}

const PENDING_DAEMON_SPLIT_PREFIX = 'pending-split-';
const PENDING_DAEMON_SPLIT_SUFFIX = '.json';

function pendingDaemonSplitDir(workspaceId: string): string {
  return join(getWorkspaceDir(workspaceId), 'split-recovery');
}

function pendingDaemonSplitFilePath(
  workspaceId: string,
  worktreeId: string,
): string {
  return join(
    pendingDaemonSplitDir(workspaceId),
    `${PENDING_DAEMON_SPLIT_PREFIX}${worktreeId}${PENDING_DAEMON_SPLIT_SUFFIX}`,
  );
}

async function mkdirDurable(dir: string): Promise<void> {
  const missing: string[] = [];
  let probe = dir;
  for (;;) {
    try {
      await lstat(probe);
      break;
    } catch (error) {
      if (!isMissingFileError(error)) throw error;
      missing.push(probe);
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  await mkdir(dir, { recursive: true });
  for (const created of missing) await flushSplitDirectory(dirname(created));
}

let pendingSplitWriteHookForTests:
  | ((record: PendingDaemonSplitRecord) => void)
  | undefined;

export function setPendingSplitWriteHookForTests(
  hook?: (record: PendingDaemonSplitRecord) => void,
): void {
  pendingSplitWriteHookForTests = hook;
}

async function writePendingDaemonSplitRecord(
  record: PendingDaemonSplitRecord,
): Promise<void> {
  pendingSplitWriteHookForTests?.(record);
  const dir = pendingDaemonSplitDir(record.source.projectId);
  await mkdirDurable(dir);
  const targetPath = pendingDaemonSplitFilePath(
    record.source.projectId,
    record.source.worktreeId,
  );
  const tmpPath = join(
    dir,
    `.${PENDING_DAEMON_SPLIT_PREFIX}${record.source.worktreeId}.${randomUUID()}.tmp`,
  );
  let renamed = false;
  try {
    const handle = await open(tmpPath, 'wx');
    try {
      await handle.writeFile(`${JSON.stringify(record)}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmpPath, targetPath);
    renamed = true;
    await flushSplitDirectory(dir);
  } finally {
    if (!renamed) await rm(tmpPath, { force: true }).catch(() => undefined);
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePendingScope(
  value: unknown,
): { readonly projectId: string; readonly worktreeId: string } | undefined {
  if (!isPlainRecord(value)) return undefined;
  if (
    typeof value.projectId !== 'string' ||
    typeof value.worktreeId !== 'string'
  )
    return undefined;
  return { projectId: value.projectId, worktreeId: value.worktreeId };
}

function parsePendingStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  if (!value.every((entry) => typeof entry === 'string')) return undefined;
  return [...value];
}

function parsePendingDaemonSplitRecord(
  raw: unknown,
): PendingDaemonSplitRecord | undefined {
  if (!isPlainRecord(raw) || raw.version !== 1) return undefined;
  const source = parsePendingScope(raw.source);
  if (
    !source ||
    typeof raw.idempotencyKey !== 'string' ||
    typeof raw.createdAt !== 'string' ||
    !isPlainRecord(raw.request) ||
    !Array.isArray(raw.reservations) ||
    !Array.isArray(raw.writtenAttachmentPaths) ||
    !Array.isArray(raw.writtenPlans)
  )
    return undefined;
  const createdWorkspaceIds = parsePendingStringArray(raw.createdWorkspaceIds);
  if (!createdWorkspaceIds) return undefined;
  const reqSource = parsePendingScope(raw.request.source);
  if (!reqSource || !Array.isArray(raw.request.targets)) return undefined;
  const targets: Omit<ChatScopeSplitParams, '_meta'>['targets'] = [];
  for (const target of raw.request.targets) {
    if (!isPlainRecord(target)) return undefined;
    const destination = parsePendingScope(target.destination);
    if (!destination) return undefined;
    const chatIds =
      target.chatIds === undefined
        ? undefined
        : parsePendingStringArray(target.chatIds);
    if (target.chatIds !== undefined && !chatIds) return undefined;
    const archiveIds =
      target.archiveIds === undefined
        ? undefined
        : parsePendingStringArray(target.archiveIds);
    if (target.archiveIds !== undefined && !archiveIds) return undefined;
    let checkoutPathRewrite:
      | { readonly fromPrefix: string; readonly toPrefix: string }
      | undefined;
    if (target.checkoutPathRewrite !== undefined) {
      if (
        !isPlainRecord(target.checkoutPathRewrite) ||
        typeof target.checkoutPathRewrite.fromPrefix !== 'string' ||
        typeof target.checkoutPathRewrite.toPrefix !== 'string'
      )
        return undefined;
      checkoutPathRewrite = {
        fromPrefix: target.checkoutPathRewrite.fromPrefix,
        toPrefix: target.checkoutPathRewrite.toPrefix,
      };
    }
    const attachmentNames =
      target.attachmentNames === undefined
        ? undefined
        : parsePendingStringArray(target.attachmentNames);
    if (target.attachmentNames !== undefined && !attachmentNames)
      return undefined;
    let attachmentDirRewrite:
      | { readonly fromDir: string; readonly toDir: string }
      | undefined;
    if (target.attachmentDirRewrite !== undefined) {
      if (
        !isPlainRecord(target.attachmentDirRewrite) ||
        typeof target.attachmentDirRewrite.fromDir !== 'string' ||
        typeof target.attachmentDirRewrite.toDir !== 'string'
      )
        return undefined;
      attachmentDirRewrite = {
        fromDir: target.attachmentDirRewrite.fromDir,
        toDir: target.attachmentDirRewrite.toDir,
      };
    }
    targets.push({
      destination,
      ...(chatIds !== undefined ? { chatIds } : {}),
      ...(archiveIds !== undefined ? { archiveIds } : {}),
      ...(checkoutPathRewrite !== undefined ? { checkoutPathRewrite } : {}),
      ...(attachmentNames !== undefined ? { attachmentNames } : {}),
      ...(attachmentDirRewrite !== undefined ? { attachmentDirRewrite } : {}),
    });
  }
  const hardDeleteChatIds =
    raw.request.hardDeleteChatIds === undefined
      ? undefined
      : parsePendingStringArray(raw.request.hardDeleteChatIds);
  if (raw.request.hardDeleteChatIds !== undefined && !hardDeleteChatIds)
    return undefined;
  const hardDeleteArchiveIds =
    raw.request.hardDeleteArchiveIds === undefined
      ? undefined
      : parsePendingStringArray(raw.request.hardDeleteArchiveIds);
  if (raw.request.hardDeleteArchiveIds !== undefined && !hardDeleteArchiveIds)
    return undefined;

  const reservations: PendingDaemonSplitReservation[] = [];
  for (const item of raw.reservations) {
    if (
      !isPlainRecord(item) ||
      typeof item.workspaceId !== 'string' ||
      typeof item.worktreeId !== 'string' ||
      typeof item.createdAt !== 'string'
    )
      return undefined;
    reservations.push({
      workspaceId: item.workspaceId,
      worktreeId: item.worktreeId,
      createdAt: item.createdAt,
    });
  }
  const writtenAttachmentPaths: PendingDaemonSplitRecord['writtenAttachmentPaths'] =
    [];
  for (const item of raw.writtenAttachmentPaths) {
    if (
      !isPlainRecord(item) ||
      typeof item.workspaceId !== 'string' ||
      typeof item.worktreeId !== 'string' ||
      typeof item.sourcePath !== 'string' ||
      typeof item.destinationPath !== 'string'
    )
      return undefined;
    writtenAttachmentPaths.push({
      workspaceId: item.workspaceId,
      worktreeId: item.worktreeId,
      sourcePath: item.sourcePath,
      destinationPath: item.destinationPath,
    });
  }
  const writtenPlans: PendingDaemonSplitRecord['writtenPlans'] = [];
  for (const item of raw.writtenPlans) {
    if (
      !isPlainRecord(item) ||
      typeof item.workspaceId !== 'string' ||
      typeof item.worktreeId !== 'string'
    )
      return undefined;
    const migratedIds = parsePendingStringArray(item.migratedIds);
    if (!migratedIds) return undefined;
    writtenPlans.push({
      workspaceId: item.workspaceId,
      worktreeId: item.worktreeId,
      migratedIds,
    });
  }
  if (
    raw.stage !== undefined &&
    raw.stage !== 'applied' &&
    raw.stage !== 'undoing' &&
    raw.stage !== 'committed' &&
    raw.stage !== 'finalizing'
  )
    return undefined;
  const stage: PendingDaemonSplitRecord['stage'] = raw.stage;
  if (raw.retainRecovery !== undefined && raw.retainRecovery !== true)
    return undefined;
  let reconciledSplitResult: ChatScopeSplitResult | undefined;
  if (raw.reconciledSplitResult !== undefined) {
    const parsedResult = CoreChatScopeSplitResultSchema.safeParse(
      raw.reconciledSplitResult,
    );
    if (!parsedResult.success) return undefined;
    reconciledSplitResult = parsedResult.data;
  }
  return {
    version: 1,
    source,
    idempotencyKey: raw.idempotencyKey,
    request: {
      source: reqSource,
      targets,
      ...(hardDeleteChatIds !== undefined ? { hardDeleteChatIds } : {}),
      ...(hardDeleteArchiveIds !== undefined ? { hardDeleteArchiveIds } : {}),
    },
    reservations,
    createdWorkspaceIds,
    writtenAttachmentPaths,
    writtenPlans,
    ...(reconciledSplitResult !== undefined ? { reconciledSplitResult } : {}),
    ...(stage !== undefined ? { stage } : {}),
    ...(raw.retainRecovery === true ? { retainRecovery: true } : {}),
    createdAt: raw.createdAt,
  };
}

export async function readPendingDaemonSplitRecord(
  workspaceId: string,
  worktreeId: string,
): Promise<PendingDaemonSplitRecord | undefined> {
  const filePath = pendingDaemonSplitFilePath(workspaceId, worktreeId);
  let stats: Awaited<ReturnType<typeof lstat>>;
  try {
    stats = await lstat(filePath);
  } catch (error) {
    if (isMissingFileError(error)) return undefined;
    throw error;
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(
      `Pending daemon split recovery record for ${workspaceId}/${worktreeId} is invalid.`,
    );
  }
  const raw = await readFile(filePath, 'utf8');
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Pending daemon split recovery record for ${workspaceId}/${worktreeId} is corrupt: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const parsed = parsePendingDaemonSplitRecord(decoded);
  if (!parsed) {
    throw new Error(
      `Pending daemon split recovery record for ${workspaceId}/${worktreeId} failed validation.`,
    );
  }
  return parsed;
}

export async function clearPendingDaemonSplitRecord(
  workspaceId: string,
  worktreeId: string,
): Promise<void> {
  const filePath = pendingDaemonSplitFilePath(workspaceId, worktreeId);
  try {
    await unlink(filePath);
  } catch (error) {
    if (isMissingFileError(error)) return;
    throw error;
  }
  await flushDirectory(pendingDaemonSplitDir(workspaceId)).catch(
    () => undefined,
  );
}

export async function listPendingDaemonSplitWorktreeIds(
  workspaceId: string,
): Promise<string[]> {
  try {
    const entries = await readdir(pendingDaemonSplitDir(workspaceId), {
      withFileTypes: true,
    });
    const ids: string[] = [];
    for (const entry of entries) {
      if (
        entry.isFile() &&
        entry.name.startsWith(PENDING_DAEMON_SPLIT_PREFIX) &&
        entry.name.endsWith(PENDING_DAEMON_SPLIT_SUFFIX)
      ) {
        const worktreeId = entry.name.slice(
          PENDING_DAEMON_SPLIT_PREFIX.length,
          -PENDING_DAEMON_SPLIT_SUFFIX.length,
        );
        if (worktreeId.length > 0) ids.push(worktreeId);
      }
    }
    return ids;
  } catch (error) {
    if (isMissingFileError(error)) return [];
    throw error;
  }
}

export async function reconcilePendingDaemonSplitItems(
  workspaceId: string,
  worktreeId: string,
): Promise<
  | {
      readonly record: PendingDaemonSplitRecord;
      readonly preservedDestinationKeys: ReadonlySet<string>;
      readonly finalized?: true;
      readonly retained?: true;
    }
  | undefined
> {
  const record = await readPendingDaemonSplitRecord(workspaceId, worktreeId);
  if (!record) return undefined;
  const { getChatScopeSplitRoute } =
    await import('../canopy-runtime/daemon-chat-scope-split-route');
  const route = getChatScopeSplitRoute();
  const preservedDestinationKeys = new Set<string>();

  if (record.stage === 'committed' || record.stage === 'finalizing') {
    if (record.stage === 'committed' && record.retainRecovery === true) {
      return {
        record,
        preservedDestinationKeys,
        finalized: true,
        retained: true,
      };
    }
    const location = record.reconciledSplitResult?.recoveryLocation;
    if (location) {
      const discard = await route.undo({
        source: record.source,
        recoveryLocation: location,
        mode: 'discard',
        idempotencyKey: pendingSplitFinalizeKey(record.idempotencyKey),
      });
      if (!discard.discardedRecovery) {
        throw new Error(
          `Daemon split (${record.idempotencyKey}) recovery cleanup is still pending.`,
        );
      }
    }
    return { record, preservedDestinationKeys, finalized: true };
  }

  let splitApplied = record.reconciledSplitResult?.outcome === 'applied';
  if (!record.reconciledSplitResult) {
    let splitResult: ChatScopeSplitResult | undefined;
    try {
      splitResult = await route.split({
        ...record.request,
        requireIdleSource: true,
        idempotencyKey: record.idempotencyKey,
      });
    } catch (error) {
      if (!isDefiniteDaemonSplitRefusal(error)) {
        throw new Error(
          `Previous daemon split (${record.idempotencyKey}) is still unresolved; destination data was retained for recovery: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }
    if (splitResult?.outcome === 'applied') {
      record.reconciledSplitResult = splitResult;
      splitApplied = true;
    }
  }

  if (splitApplied && record.reconciledSplitResult?.recoveryLocation) {
    if (record.stage !== 'undoing') {
      record.stage = 'undoing';
      await writePendingDaemonSplitRecord(record);
    }
    const undoResult = await route.undo({
      source: record.source,
      recoveryLocation: record.reconciledSplitResult.recoveryLocation,
      destinations: record.reconciledSplitResult.destinations,
      discardRecovery: true,
      idempotencyKey: pendingSplitUndoKey(record.idempotencyKey),
    });
    if (undoResult.outcome !== 'applied') {
      throw new Error(
        `Daemon split reconciliation undo was rejected (${undoResult.refusal?.operation ?? 'protected'}).`,
      );
    }
    for (const dest of undoResult.preservedDestinations) {
      preservedDestinationKeys.add(
        destinationItemKey(dest.projectId, dest.worktreeId),
      );
    }
  } else if (!splitApplied) {
    for (const res of record.reservations) {
      try {
        const meta = await readDaemonSplitChatMetadata(
          res.workspaceId,
          res.worktreeId,
        );
        if (
          meta.chatsFile.tabs.length > 0 ||
          (meta.chatsFile.pendingQuestions?.length ?? 0) > 0 ||
          meta.archivesFile.archived.length > 0
        ) {
          preservedDestinationKeys.add(
            destinationItemKey(res.workspaceId, res.worktreeId),
          );
        }
      } catch {
        preservedDestinationKeys.add(
          destinationItemKey(res.workspaceId, res.worktreeId),
        );
      }
    }
  }

  await readSplitTrackedPlans(workspaceId, worktreeId);
  for (const written of record.writtenAttachmentPaths) {
    if (
      preservedDestinationKeys.has(
        destinationItemKey(written.workspaceId, written.worktreeId),
      )
    )
      continue;
    const { sourcePath, destinationPath } = written;
    const copy = await bytesAt(destinationPath);
    const original = await bytesAt(sourcePath);
    if (copy && !original) {
      await mkdir(dirname(sourcePath), { recursive: true });
      await rename(destinationPath, sourcePath);
    } else if (copy && original?.equals(copy)) await rm(destinationPath);
  }
  for (const written of record.writtenPlans) {
    if (
      preservedDestinationKeys.has(
        destinationItemKey(written.workspaceId, written.worktreeId),
      )
    )
      continue;
    const { workspaceId: project, worktreeId: worktree } = written;
    for (const planId of written.migratedIds) {
      const originals = await readSplitTrackedPlans(workspaceId, worktreeId);
      const original = originals.find(({ id }) => id === planId);
      const copies = await readSplitTrackedPlans(project, worktree);
      const copy = copies.find(({ id }) => id === planId);
      if (original && copy && planState(original) === planState(copy))
        await deleteTrackedPlan(project, worktree, planId);
    }
  }
  return { record, preservedDestinationKeys };
}

export class SplitExecutionMigrationRollbackError extends Error {
  readonly migrationError: unknown;
  readonly rollbackError: unknown;

  constructor(migrationError: unknown, rollbackError: unknown) {
    const migrationMessage =
      migrationError instanceof Error
        ? migrationError.message
        : String(migrationError);
    const rollbackMessage =
      rollbackError instanceof Error
        ? rollbackError.message
        : String(rollbackError);
    super(
      `Split execution migration failed (${migrationMessage}) and rollback could not restore every execution (${rollbackMessage}). Destination state was retained for recovery.`,
    );
    this.name = 'SplitExecutionMigrationRollbackError';
    this.migrationError = migrationError;
    this.rollbackError = rollbackError;
  }
}

async function clearMovedSourcePlans(
  workspaceId: string,
  worktreeId: string,
): Promise<void> {
  try {
    await deleteTrackedPlansForWorktree(workspaceId, worktreeId);
  } catch (error) {
    if (
      !(error instanceof CanopyOperationError) ||
      error.payload.kind !== 'unavailable'
    ) {
      throw error;
    }
    const { queueWorktreeDataPurge } =
      await import('./worktree-data-purge-queue');
    await queueWorktreeDataPurge({ projectId: workspaceId, worktreeId });
  }
}

export async function migrateSplitChatsAndPlans(params: {
  workspaceId: string;
  worktreeId: string;
  analysis: SplitWorktreeItemsAnalysis;
  targets: SplitItemsMigrationTarget[];
  hardDeleteRepoIds?: ReadonlySet<string>;
  reservations?: readonly PendingDaemonSplitReservation[];
  createdWorkspaceIds?: readonly string[];
}): Promise<SplitItemsMigrationUndo> {
  const {
    workspaceId,
    worktreeId,
    analysis,
    targets,
    hardDeleteRepoIds = new Set<string>(),
    reservations = [],
    createdWorkspaceIds = [],
  } = params;
  const sourcePlans = await readSplitTrackedPlans(workspaceId, worktreeId);
  const undo: SplitItemsMigrationUndo = {
    workspaceId,
    worktreeId,
    sourcePlans,
    writtenChatFiles: [],
    writtenArchiveFiles: [],
    writtenPlanFiles: [],
    writtenAttachmentFiles: [],
    sourceAttachmentMoves: [],
    daemonChatOwned: true,
  };
  const sourceAttachmentsDir = getWorktreeAttachmentsDir(
    workspaceId,
    worktreeId,
  );

  const movedPlanIds = new Set<string>();
  const daemonTargets: Array<{
    destination: { projectId: string; worktreeId: string };
    chatIds?: string[];
    archiveIds?: string[];
    checkoutPathRewrite: { fromPrefix: string; toPrefix: string };
    attachmentNames?: string[];
    attachmentDirRewrite?: { fromDir: string; toDir: string };
  }> = [];
  const hardDeleteChatIds: string[] = [];
  const hardDeleteArchiveIds: string[] = [];
  let daemonSplitAttempted = false;
  try {
    for (const target of targets) {
      const items = analysis.perRepo.get(target.repoId);
      if (!items) {
        continue;
      }
      const attachmentNames = new Set(items.attachmentNames ?? []);
      const destinationAttachmentsDir = getWorktreeAttachmentsDir(
        target.destinationWorkspaceId,
        target.destinationWorktreeId,
      );
      if (attachmentNames.size > 0) {
        await mkdir(destinationAttachmentsDir, { recursive: true });
        for (const name of Array.from(attachmentNames)) {
          const sourcePath = join(sourceAttachmentsDir, name);
          const destinationPath = join(destinationAttachmentsDir, name);
          await copyFile(sourcePath, destinationPath);
          undo.writtenAttachmentFiles?.push({
            workspaceId: target.destinationWorkspaceId,
            worktreeId: target.destinationWorktreeId,
            sourcePath,
            destinationPath,
          });
        }
      }
      const movingTabs = [...items.chatTabs, ...items.fileTabs];
      const movingTabIds = movingTabs.map((tab) => tab.id);
      const movingArchiveIds = items.archivedChats.map((entry) => entry.tab.id);
      if (movingTabIds.length > 0 || movingArchiveIds.length > 0) {
        daemonTargets.push({
          destination: {
            projectId: target.destinationWorkspaceId,
            worktreeId: target.destinationWorktreeId,
          },
          ...(movingTabIds.length > 0 ? { chatIds: movingTabIds } : {}),
          ...(movingArchiveIds.length > 0
            ? { archiveIds: movingArchiveIds }
            : {}),
          checkoutPathRewrite: {
            fromPrefix: target.oldCheckoutPath,
            toPrefix: target.newCheckoutPath,
          },
          ...(attachmentNames.size > 0
            ? {
                attachmentNames: Array.from(attachmentNames),
                attachmentDirRewrite: {
                  fromDir: sourceAttachmentsDir,
                  toDir: destinationAttachmentsDir,
                },
              }
            : {}),
        });
      }
      if (items.plans.length > 0) {
        await installRestoredTrackedPlans(
          target.destinationWorkspaceId,
          target.destinationWorktreeId,
          items.plans.map((plan) => ({
            ...plan,
            sourceRepoId:
              plan.sourceRepoId === undefined
                ? undefined
                : WORKSPACE_ROOT_REPO_ID,
          })),
        );
        undo.writtenPlanFiles.push({
          workspaceId: target.destinationWorkspaceId,
          worktreeId: target.destinationWorktreeId,
          migratedIds: items.plans.map((plan) => plan.id),
        });
        for (const plan of items.plans) {
          movedPlanIds.add(plan.id);
        }
      }
    }

    for (const repoId of Array.from(hardDeleteRepoIds)) {
      const items = analysis.perRepo.get(repoId);
      if (!items) {
        continue;
      }
      for (const tab of [...items.chatTabs, ...items.fileTabs]) {
        hardDeleteChatIds.push(tab.id);
      }
      for (const entry of items.archivedChats) {
        hardDeleteArchiveIds.push(entry.tab.id);
      }
      for (const plan of items.plans) {
        movedPlanIds.add(plan.id);
      }
    }

    if (
      daemonTargets.length > 0 ||
      hardDeleteChatIds.length > 0 ||
      hardDeleteArchiveIds.length > 0
    ) {
      const { getChatScopeSplitRoute } =
        await import('../canopy-runtime/daemon-chat-scope-split-route');
      const requestKey = randomUUID();
      undo.daemonChatSplitRequestKey = requestKey;
      const daemonSplitRequest: Omit<ChatScopeSplitParams, '_meta'> = {
        source: { projectId: workspaceId, worktreeId },
        targets: daemonTargets,
        ...(hardDeleteChatIds.length > 0 ? { hardDeleteChatIds } : {}),
        ...(hardDeleteArchiveIds.length > 0 ? { hardDeleteArchiveIds } : {}),
      };
      const pendingRecord: PendingDaemonSplitRecord = {
        version: 1,
        source: { projectId: workspaceId, worktreeId },
        idempotencyKey: requestKey,
        request: daemonSplitRequest,
        reservations: reservations.map((res) => ({
          workspaceId: res.workspaceId,
          worktreeId: res.worktreeId,
          createdAt: res.createdAt,
        })),
        createdWorkspaceIds: [...createdWorkspaceIds],
        writtenAttachmentPaths: (undo.writtenAttachmentFiles ?? []).map(
          (entry) => ({
            workspaceId: entry.workspaceId,
            worktreeId: entry.worktreeId,
            sourcePath: entry.sourcePath,
            destinationPath: entry.destinationPath,
          }),
        ),
        writtenPlans: undo.writtenPlanFiles.map((entry) => ({
          workspaceId: entry.workspaceId,
          worktreeId: entry.worktreeId,
          migratedIds: [...entry.migratedIds],
        })),
        createdAt: new Date().toISOString(),
      };
      await writePendingDaemonSplitRecord(pendingRecord);
      undo.pendingDaemonSplit = pendingRecord;
      daemonSplitAttempted = true;
      const result = await getChatScopeSplitRoute().split({
        ...daemonSplitRequest,
        requireIdleSource: true,
        idempotencyKey: requestKey,
      });
      if (result.outcome !== 'applied') {
        throw new Error(
          `Split chat migration was rejected (${result.refusal?.operation ?? 'protected'}).`,
        );
      }
      undo.daemonChatSplit = {
        recoveryLocation: result.recoveryLocation,
        destinations: [...result.destinations],
      };
      pendingRecord.reconciledSplitResult = result;
      pendingRecord.stage = 'applied';
      await writePendingDaemonSplitRecord(pendingRecord).catch(() => undefined);
      for (const dest of result.destinations) {
        if (dest.migratedChatIds.length > 0) {
          undo.writtenChatFiles.push({
            workspaceId: dest.destination.projectId,
            worktreeId: dest.destination.worktreeId,
            migratedIds: [...dest.migratedChatIds],
          });
        }
        if (dest.migratedArchiveIds.length > 0) {
          undo.writtenArchiveFiles.push({
            workspaceId: dest.destination.projectId,
            worktreeId: dest.destination.worktreeId,
            migratedIds: [...dest.migratedArchiveIds],
          });
        }
      }
    } else {
      await requireIdleSplitSource(workspaceId, worktreeId);
    }
    if (movedPlanIds.size > 0) {
      const remainingPlans = sourcePlans.filter(
        (plan) => !movedPlanIds.has(plan.id),
      );
      if (remainingPlans.length > 0) {
        await installRestoredTrackedPlans(
          workspaceId,
          worktreeId,
          remainingPlans,
        );
      } else {
        await clearMovedSourcePlans(workspaceId, worktreeId);
      }
    }
    const rootAttachmentNames = new Set(analysis.root.attachmentNames ?? []);
    const repoOnlyAttachmentNames = new Set(
      Array.from(analysis.perRepo.values())
        .flatMap((items) => items.attachmentNames ?? [])
        .filter((name) => !rootAttachmentNames.has(name)),
    );
    if (repoOnlyAttachmentNames.size > 0) {
      const backupDir = await mkdtemp(
        join(
          dirname(sourceAttachmentsDir),
          `${basename(sourceAttachmentsDir)}-split-`,
        ),
      );
      undo.sourceAttachmentBackupDir = backupDir;
      for (const name of Array.from(repoOnlyAttachmentNames)) {
        const sourcePath = join(sourceAttachmentsDir, name);
        const backupPath = join(backupDir, name);
        await rename(sourcePath, backupPath);
        undo.sourceAttachmentMoves?.push({ sourcePath, backupPath });
      }
    }
    return undo;
  } catch (error) {
    if (
      daemonSplitAttempted &&
      !undo.daemonChatSplit &&
      isUncertainDaemonSplitError(error)
    ) {
      throw new SplitItemsMigrationRollbackError(
        error,
        new Error(
          `Daemon split outcome is uncertain for request key ${undo.daemonChatSplitRequestKey ?? 'unknown'}; destination data was retained pending daemon reconciliation.`,
        ),
        { daemonSplitRequestKey: undo.daemonChatSplitRequestKey },
      );
    }
    const chatsMoved =
      undo.daemonChatSplit !== undefined ||
      undo.writtenChatFiles.length > 0 ||
      undo.writtenArchiveFiles.length > 0;
    try {
      await undoSplitChatsAndPlansMigration(undo);
    } catch (rollbackError) {
      throw new SplitItemsMigrationRollbackError(error, rollbackError);
    }
    if (chatsMoved) throw new SplitItemsTakenBackError(error);
    throw error instanceof Error ? error : new Error(String(error));
  }
}

async function advancePendingDaemonSplit(
  undo: SplitItemsMigrationUndo,
  stage: NonNullable<PendingDaemonSplitRecord['stage']>,
): Promise<void> {
  const pending = undo.pendingDaemonSplit;
  if (!pending) return;
  pending.stage = stage;
  await writePendingDaemonSplitRecord(pending);
}

async function settlePendingDaemonSplit(
  undo: SplitItemsMigrationUndo,
): Promise<void> {
  const pending = undo.pendingDaemonSplit;
  if (!pending) return;
  try {
    await clearPendingDaemonSplitRecord(
      pending.source.projectId,
      pending.source.worktreeId,
    );
    undo.pendingDaemonSplit = undefined;
  } catch {}
}

export async function markSplitChatsAndPlansKept(
  undo: SplitItemsMigrationUndo,
  options: { readonly retainRecovery: boolean },
): Promise<void> {
  const pending = undo.pendingDaemonSplit;
  if (!pending) return;
  if (options.retainRecovery) pending.retainRecovery = true;
  await advancePendingDaemonSplit(undo, 'committed');
}

export async function finalizeSplitChatsAndPlansMigration(
  undo: SplitItemsMigrationUndo,
): Promise<void> {
  if (undo.daemonChatSplit?.recoveryLocation) {
    await advancePendingDaemonSplit(undo, 'finalizing');
    const { getChatScopeSplitRoute } =
      await import('../canopy-runtime/daemon-chat-scope-split-route');
    const result = await getChatScopeSplitRoute().undo({
      source: { projectId: undo.workspaceId, worktreeId: undo.worktreeId },
      recoveryLocation: undo.daemonChatSplit.recoveryLocation,
      mode: 'discard',
      ...(undo.daemonChatSplitRequestKey !== undefined
        ? {
            idempotencyKey: pendingSplitFinalizeKey(
              undo.daemonChatSplitRequestKey,
            ),
          }
        : {}),
    });
    if (!result.discardedRecovery) {
      throw new Error(
        'Daemon split recovery cleanup is pending; recovery handle was retained.',
      );
    }
    undo.daemonChatSplit = undefined;
  }
  await settlePendingDaemonSplit(undo);
  if (!undo.sourceAttachmentBackupDir) return;
  await rm(undo.sourceAttachmentBackupDir, { recursive: true, force: true });
  undo.sourceAttachmentMoves = [];
  undo.sourceAttachmentBackupDir = undefined;
}

export async function undoSplitChatsAndPlansMigration(
  undo: SplitItemsMigrationUndo,
): Promise<void> {
  if ((undo.sourceAttachmentMoves?.length ?? 0) > 0) {
    await mkdir(dirname(undo.sourceAttachmentMoves?.[0]?.sourcePath ?? ''), {
      recursive: true,
    });
    for (const moved of undo.sourceAttachmentMoves ?? []) {
      await rename(moved.backupPath, moved.sourcePath);
    }
    if (undo.sourceAttachmentBackupDir) {
      await rm(undo.sourceAttachmentBackupDir, {
        recursive: true,
        force: true,
      });
    }
  }
  const preservedDestinations = new Set<string>();
  if (undo.daemonChatSplit?.recoveryLocation) {
    await advancePendingDaemonSplit(undo, 'undoing');
    const { getChatScopeSplitRoute } =
      await import('../canopy-runtime/daemon-chat-scope-split-route');
    const result = await getChatScopeSplitRoute().undo({
      source: { projectId: undo.workspaceId, worktreeId: undo.worktreeId },
      recoveryLocation: undo.daemonChatSplit.recoveryLocation,
      destinations: undo.daemonChatSplit.destinations,
      discardRecovery: true,
      ...(undo.daemonChatSplitRequestKey !== undefined
        ? {
            idempotencyKey: pendingSplitUndoKey(undo.daemonChatSplitRequestKey),
          }
        : {}),
    });
    if (result.outcome !== 'applied') {
      throw new Error(
        `Split chat undo was rejected (${result.refusal?.operation ?? 'protected'}).`,
      );
    }
    for (const dest of result.preservedDestinations) {
      preservedDestinations.add(
        destinationItemKey(dest.projectId, dest.worktreeId),
      );
    }
    if (result.discardedRecovery) {
      undo.daemonChatSplit = undefined;
    }
  } else if (
    undo.writtenChatFiles.length > 0 ||
    undo.writtenArchiveFiles.length > 0
  ) {
    throw new Error(
      'Cannot undo daemon split chats: recovery handle is missing.',
    );
  }
  if (undo.sourcePlans.length > 0) {
    await installRestoredTrackedPlans(
      undo.workspaceId,
      undo.worktreeId,
      undo.sourcePlans,
    );
  }
  for (const written of undo.writtenAttachmentFiles ?? []) {
    if (
      preservedDestinations.has(
        destinationItemKey(written.workspaceId, written.worktreeId),
      )
    )
      continue;
    await rm(written.destinationPath, { force: true });
  }
  for (const written of undo.writtenPlanFiles) {
    if (
      preservedDestinations.has(
        destinationItemKey(written.workspaceId, written.worktreeId),
      )
    )
      continue;
    for (const planId of written.migratedIds) {
      await deleteTrackedPlan(written.workspaceId, written.worktreeId, planId);
    }
  }
  await settlePendingDaemonSplit(undo);
}

export async function undoSplitChatsAndPlansTargetMigration(
  undo: SplitItemsMigrationUndo,
  target: SplitItemsMigrationTarget,
): Promise<{ readonly preserved: boolean }> {
  const matchesTarget = (entry: {
    workspaceId: string;
    worktreeId: string;
  }): boolean =>
    entry.workspaceId === target.destinationWorkspaceId &&
    entry.worktreeId === target.destinationWorktreeId;
  const chatIds = new Set(
    undo.writtenChatFiles
      .filter(matchesTarget)
      .flatMap((entry) => entry.migratedIds),
  );
  const archiveIds = new Set(
    undo.writtenArchiveFiles
      .filter(matchesTarget)
      .flatMap((entry) => entry.migratedIds),
  );
  const planIds = new Set(
    undo.writtenPlanFiles
      .filter(matchesTarget)
      .flatMap((entry) => entry.migratedIds),
  );
  const attachmentFiles = (undo.writtenAttachmentFiles ?? []).filter(
    matchesTarget,
  );

  for (const attachment of attachmentFiles) {
    await mkdir(dirname(attachment.sourcePath), { recursive: true });
    await copyFile(attachment.destinationPath, attachment.sourcePath);
  }

  let preserveDestination = false;
  if (undo.daemonChatSplit?.recoveryLocation) {
    const destEntry = undo.daemonChatSplit.destinations.find(
      (entry) =>
        entry.destination.projectId === target.destinationWorkspaceId &&
        entry.destination.worktreeId === target.destinationWorktreeId,
    );
    if (destEntry) {
      const { getChatScopeSplitRoute } =
        await import('../canopy-runtime/daemon-chat-scope-split-route');
      const result = await getChatScopeSplitRoute().undo({
        source: { projectId: undo.workspaceId, worktreeId: undo.worktreeId },
        recoveryLocation: undo.daemonChatSplit.recoveryLocation,
        restoreChatIds: destEntry.migratedChatIds,
        restoreArchiveIds: destEntry.migratedArchiveIds,
        destinations: [destEntry],
        discardRecovery: false,
      });
      if (result.outcome !== 'applied') {
        throw new Error(
          `Split target chat undo was rejected (${result.refusal?.operation ?? 'protected'}).`,
        );
      }
      preserveDestination = result.preservedDestinations.length > 0;
      undo.daemonChatSplit.destinations =
        undo.daemonChatSplit.destinations.filter(
          (entry) => entry !== destEntry,
        );
    } else if (chatIds.size > 0 || archiveIds.size > 0) {
      throw new Error(
        'Cannot restore split chats for target: destination entry is missing from daemon split handle.',
      );
    }
  } else if (chatIds.size > 0 || archiveIds.size > 0) {
    throw new Error(
      'Cannot restore split chats for target: daemon split recovery handle is missing.',
    );
  }
  const restoredPlans = undo.sourcePlans.filter((plan) => planIds.has(plan.id));
  if (restoredPlans.length > 0) {
    const currentPlans = await readSplitTrackedPlans(
      undo.workspaceId,
      undo.worktreeId,
    );
    const currentPlanIds = new Set(currentPlans.map((plan) => plan.id));
    await installRestoredTrackedPlans(undo.workspaceId, undo.worktreeId, [
      ...currentPlans,
      ...restoredPlans.filter((plan) => !currentPlanIds.has(plan.id)),
    ]);
  }
  if (!preserveDestination) {
    for (const written of undo.writtenPlanFiles.filter(matchesTarget)) {
      for (const planId of written.migratedIds) {
        await deleteTrackedPlan(
          written.workspaceId,
          written.worktreeId,
          planId,
        );
      }
    }
    for (const attachment of attachmentFiles) {
      await rm(attachment.destinationPath, { force: true });
    }
  }
  return { preserved: preserveDestination };
}

export async function deleteSplitPipelineExecutions(
  executions: ExecutionSummary[],
): Promise<void> {
  const executionsDir = createElectronExecutionRuntime().executionsDir;
  try {
    await settleAll(
      executions.map((execution) =>
        deleteExecutionArtifacts(execution.id, executionsDir),
      ),
    );
  } finally {
    if (executions.length > 0) {
      notifyDurablePausedPipelinesChanged(
        executions.map((execution) => execution.id),
      );
    }
  }
}

export async function migrateSplitPipelineExecutions(params: {
  workspaceId: string;
  worktreeId: string;
  targets: SplitItemsMigrationTarget[];
}): Promise<Map<string, ExecutionState>> {
  const executionsDir = createElectronExecutionRuntime().executionsDir;
  const snapshots = new Map<string, ExecutionState>();
  const summaries = await listWorktreeExecutionSummaries(
    params.workspaceId,
    params.worktreeId,
  );
  const rewrites = params.targets.map((target) => ({
    fromRoot: target.oldCheckoutPath,
    toRoot: target.newCheckoutPath,
  }));
  try {
    for (const summary of summaries) {
      const target = [...params.targets]
        .sort((a, b) => b.oldCheckoutPath.length - a.oldCheckoutPath.length)
        .find(
          (candidate) =>
            summary.cwd &&
            pathTailInFolder(candidate.oldCheckoutPath, summary.cwd) !== null,
        );
      if (!target) {
        continue;
      }
      const state = await loadExecutionState(summary.id, executionsDir);
      if (!state) {
        continue;
      }
      snapshots.set(summary.id, state);
      const relocated = relocateExecutionCheckout(state, {
        sourceWorkspaceId: params.workspaceId,
        sourceWorktreeId: params.worktreeId,
        destinationWorkspaceId: target.destinationWorkspaceId,
        destinationWorktreeId: target.destinationWorktreeId,
        rewrites,
      });
      await saveExecutionState(
        {
          ...relocated,
          project_id: target.destinationWorkspaceId,
          worktree_id: target.destinationWorktreeId,
        },
        executionsDir,
      );
    }
  } catch (error) {
    try {
      await restoreSplitExecutionSnapshots(snapshots);
    } catch (rollbackError) {
      throw new SplitExecutionMigrationRollbackError(error, rollbackError);
    }
    throw error;
  }
  if (snapshots.size > 0) {
    notifyDurablePausedPipelinesChanged(Array.from(snapshots.keys()));
  }
  return snapshots;
}

export async function restoreSplitExecutionSnapshots(
  snapshots: Map<string, ExecutionState>,
): Promise<void> {
  const executionsDir = createElectronExecutionRuntime().executionsDir;
  try {
    for (const state of Array.from(snapshots.values())) {
      await saveExecutionState(state, executionsDir);
    }
  } finally {
    if (snapshots.size > 0) {
      notifyDurablePausedPipelinesChanged(Array.from(snapshots.keys()));
    }
  }
}

export async function restoreSplitExecutionSnapshotsForTarget(
  snapshots: Map<string, ExecutionState>,
  target: SplitItemsMigrationTarget,
): Promise<void> {
  const targetSnapshots = new Map<string, ExecutionState>();
  for (const [executionId, state] of Array.from(snapshots.entries())) {
    if (pathTailInFolder(target.oldCheckoutPath, state.cwd) !== null) {
      targetSnapshots.set(executionId, state);
    }
  }
  await restoreSplitExecutionSnapshots(targetSnapshots);
}

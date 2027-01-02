import { createHash } from 'node:crypto';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CanopyOperationError,
  canopyInvalidArgumentError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  InvalidStandaloneArchiveSnapshotError,
  migrateStandaloneHistorySnapshot,
} from '@canopy/core-runtime/node/chat/history-archive-migration';
import { ChatScopePathEscapeError } from '@canopy/core-runtime/node/chat/host/workspace/chat-scope-paths';
import {
  listHistoryChatIdsIn,
  readHistoryArchiveListing,
} from '@canopy/core-runtime/node/chat/history-index';
import { withHistoryWorkspaceQueue } from '@canopy/core-runtime/node/chat/history-writes';
import { LegacyChatInput } from '@canopy/core-runtime/node/chat/state/lib/legacy-chat-input';
import { ChatStateV2Backend } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-backend';
import type { ChatScopeKey } from '@canopy/core-runtime/node/chat/state/services/chat-state-contracts';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { readCommittedChatIndexes } from '@canopy/core-runtime/node/chat/storage/chat-storage-read';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import { KeyedOutcomes } from '@canopy/core-runtime/node/operations/keyed-outcomes';
import {
  assertStorageWriteAllowed,
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CORE_CHAT_STANDALONE_INSTRUCTION_DEFINITIONS,
  CoreChatHistoryArchiveResumedTabSchema,
  CoreWorkspacePluginSelectionsSchema,
  type CoreChatBundleMcpChoices,
  type CoreChatHistoryArchiveResumedTab,
  type CoreChatHistoryArchiveResumeParams,
  type CoreChatHistoryArchiveResumeResult,
  type CoreChatStandaloneInitParams,
  type CoreChatStandaloneInitResult,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  COWORK_HOME_WORKTREE_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { stableStringify } from '@canopy/protocol/plans';
import { desktopSharedPluginSelectionsNormalizer } from './canopy-json-source';
import { keepReturningChat } from './catalog-selection';
import { hasQueuedMessage } from './chat-host-adhoc-migrate';
import { mayHoldUnopenedMessage } from './chat-host-archive';
import { isDaemonWorkflowChatScope } from './chat-host-events';
import { readCoworkWorkspaceId } from './chat-host-fork';
import { isEmptyStarterTab, type PersistedChatTab } from './chat-host-ports';
import {
  assertDerivedChatStorageConfined,
  assertNoSymlinkChain,
} from './chat-host-reads';
import { isRetiringWorkEntry } from './chat-host-scope';
import { chatStorageRefusalIn } from './chat-storage-refusals';
import { portableDaemonArchivedTab } from './chat-host-transcript-projection';

const INIT_OPERATION = 'core.chat.standalone.init';
const RESUME_OPERATION = 'core.chat.history.archive.resume';

const MAX_ARCHIVE_RETENTION_ADMISSIONS_PER_INIT = 32;

const CHAT_SCOPE_DELETING_CODE = 'core.chat.scope.deleting';

const RESUMED_COPY_READ_BATCH = 8;

type ChatCoreMutation = Parameters<
  ChatStateV2Repository['transact']
>[1][number];

export interface DaemonChatStandaloneModuleOptions {
  readonly dataRoot: string;
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly admitScopeWrite: <T>(
    scope: ChatScopeKey,
    run: () => Promise<T>,
  ) => Promise<T>;
  readonly ownershipRows?: readonly StorageOwnershipRow[];
  readonly now?: () => number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error))
    return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

function isChatScopeDeleting(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.code === CHAT_SCOPE_DELETING_CODE
  );
}

function archiveWorktreeId(projectId: string): string {
  return projectId === APP_ADVISOR_PROJECT_ID
    ? APP_ADVISOR_WORKTREE_ID
    : COWORK_HOME_WORKTREE_ID;
}

export function daemonChatStandaloneUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'The daemon chat state host is not ready.',
    retry: { kind: 'same_request', delayMs: 1000 },
  });
}

function resumeUnavailableError(cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message: 'The daemon chat state host is not ready.',
      retry: { kind: 'same_idempotency_key', delayMs: 1000 },
    },
    cause,
  );
}

function standaloneInvalidStateError(
  message: string,
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: 'core.chat.standalone.invalidState',
      message,
      retry: { kind: 'never' },
    },
    cause,
  );
}

function standaloneScopeDeletingError(cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: 'core.chat.standalone.scopeDeleting',
      message: "The workspace's chat scope is being removed.",
      retry: { kind: 'same_request', delayMs: 1000 },
    },
    cause,
  );
}

function resumeNotFoundError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: 'core.chat.history.archive.resume.notFound',
    message: 'Archive snapshot not found.',
    retry: { kind: 'never' },
  });
}

function resumeInvalidStateError(
  message: string,
  cause?: unknown,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: 'core.chat.history.archive.resume.invalidState',
      message,
      retry: { kind: 'never' },
    },
    cause,
  );
}

function resumeKeyReusedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'conflict',
    code: 'core.chat.history.archive.resume.idempotencyKeyReused',
    message: 'This idempotency key was used with other parameters.',
    retry: { kind: 'never' },
  });
}

function resumeScopeDeletingError(cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'failed_precondition',
      code: 'core.chat.history.archive.resume.scopeDeleting',
      message: 'A chat scope this resume uses is being removed.',
      retry: { kind: 'never' },
    },
    cause,
  );
}

interface WorkspaceInitConfig {
  readonly workspaceType?: string;
  readonly archiveRetentionDays?: number;
}

async function readWorkspaceInitConfig(
  dataRoot: string,
  workspaceId: string,
  realRoot: string,
): Promise<WorkspaceInitConfig> {
  const segments = ['workspaces', workspaceId, 'workspace.json'];
  let present: boolean;
  try {
    present = await assertNoSymlinkChain(dataRoot, segments, 'file', realRoot);
  } catch (error) {
    if (error instanceof ChatScopePathEscapeError)
      throw standaloneInvalidStateError(
        'The workspace configuration must be a regular file.',
        error,
      );
    throw error;
  }
  if (!present) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(join(dataRoot, ...segments), 'utf8'));
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return {};
    throw standaloneInvalidStateError(
      'The workspace configuration could not be read.',
      error,
    );
  }
  if (!isRecord(parsed))
    throw standaloneInvalidStateError(
      'The workspace configuration could not be read.',
    );
  const workspaceType =
    typeof parsed.type === 'string' && parsed.type.length <= 128
      ? parsed.type
      : undefined;
  const cowork = isRecord(parsed.cowork) ? parsed.cowork : undefined;
  const archiveRetentionDays =
    typeof cowork?.archiveRetentionDays === 'number' &&
    Number.isFinite(cowork.archiveRetentionDays)
      ? cowork.archiveRetentionDays
      : undefined;
  return {
    ...(workspaceType !== undefined ? { workspaceType } : {}),
    ...(archiveRetentionDays !== undefined ? { archiveRetentionDays } : {}),
  };
}

async function assertPathNotSymlinkIfPresent(
  path: string,
  message: string,
): Promise<void> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) {
      throw standaloneInvalidStateError(message);
    }
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return;
    throw error;
  }
}

async function ensureChatDirectories(
  dataRoot: string,
  workspaceId: string,
  realRoot: string,
  ownershipRows: readonly StorageOwnershipRow[],
): Promise<void> {
  const workspacesDir = join(dataRoot, 'workspaces');
  await assertPathNotSymlinkIfPresent(
    workspacesDir,
    'Workspaces directory must not be a symbolic link.',
  );
  const workspaceDir = join(workspacesDir, workspaceId);
  await assertPathNotSymlinkIfPresent(
    workspaceDir,
    'Workspace directory must not be a symbolic link.',
  );

  const historyDir = join(workspaceDir, 'chat-history');
  const derivedDir = join(workspaceDir, 'derived');
  await assertPathNotSymlinkIfPresent(
    historyDir,
    'Chat history directory must not be a symbolic link.',
  );
  await assertPathNotSymlinkIfPresent(
    derivedDir,
    'Derived directory must not be a symbolic link.',
  );

  assertStorageWriteAllowed('chat_history_legacy', 'daemon', ownershipRows);
  await Promise.all([
    mkdir(historyDir, { recursive: true }),
    mkdir(derivedDir, { recursive: true }),
  ]);

  await assertNoSymlinkChain(
    dataRoot,
    ['workspaces', workspaceId, 'chat-history'],
    'directory',
    realRoot,
  );
  await assertNoSymlinkChain(
    dataRoot,
    ['workspaces', workspaceId, 'derived'],
    'directory',
    realRoot,
  );
}

async function readWorkEntryIdsSafe(
  dataRoot: string,
  workspaceId: string,
  realRoot: string,
): Promise<string[]> {
  const segments = ['workspaces', workspaceId, 'work-entries.json'];
  if (!(await assertNoSymlinkChain(dataRoot, segments, 'file', realRoot))) {
    return [];
  }
  try {
    const raw = await readFile(join(dataRoot, ...segments), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !Array.isArray(parsed.entries)) return [];
    const ids: string[] = [];
    for (const entry of parsed.entries) {
      if (
        isRecord(entry) &&
        typeof entry.id === 'string' &&
        isValidId(entry.id)
      )
        ids.push(entry.id);
    }
    return ids;
  } catch {
    return [];
  }
}

async function readScopeArchiveTimestamps(
  workspaceDir: string,
  worktreeId: string,
): Promise<Array<{ chatId: string; archivedAt: string }>> {
  const file = `${worktreeId}.json`;
  const paths = {
    tabs: join(workspaceDir, 'chats', file),
    archives: join(workspaceDir, 'chat-archives', file),
    journal: join(workspaceDir, 'chat-journals', `${worktreeId}.jsonl`),
  };
  const committed = await readCommittedChatIndexes(paths);
  if (committed) {
    return committed.archive.archived.map((entry) => ({
      chatId: entry.tab.id,
      archivedAt: entry.archivedAt,
    }));
  }
  try {
    const info = await lstat(paths.archives);
    if (!info.isFile()) return [];
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return [];
    throw error;
  }
  const scratch = await mkdtemp(join(tmpdir(), 'canopy-standalone-retention-'));
  let input: LegacyChatInput | undefined;
  try {
    input = await LegacyChatInput.create(scratch);
    const parsed = await input.snapshot(paths.archives);
    if (!isRecord(parsed) || !Array.isArray(parsed.archived)) return [];
    const rows: Array<{ chatId: string; archivedAt: string }> = [];
    for (const entry of parsed.archived) {
      if (
        isRecord(entry) &&
        typeof entry.archivedAt === 'string' &&
        isRecord(entry.tab) &&
        typeof entry.tab.id === 'string'
      ) {
        rows.push({ chatId: entry.tab.id, archivedAt: entry.archivedAt });
      }
    }
    return rows;
  } finally {
    await input?.close();
    await rm(scratch, { recursive: true, force: true });
  }
}

function keepFor(
  choices: CoreChatBundleMcpChoices | undefined,
): (tab: PersistedChatTab) => PersistedChatTab {
  if (!choices) return (tab) => tab;
  return keepReturningChat({
    serverKeys: choices.serverKeys,
    previous: choices.previous,
    next: choices.next,
    connectorScope: choices.next.connectorScope,
    global: choices.global,
  });
}

interface ResumedTabIdentity {
  readonly tabId: string;
  readonly keyPrefix: string;
}

function resumedTabIdentity(
  principalId: string,
  idempotencyKey: string,
  params: CoreChatHistoryArchiveResumeParams,
): ResumedTabIdentity {
  const digest = (value: string): string =>
    createHash('sha256').update(value).digest('hex').slice(0, 32);
  const keyPrefix = `resume-${digest(JSON.stringify([principalId, idempotencyKey]))}-`;
  return {
    keyPrefix,
    tabId: `${keyPrefix}${digest(stableStringify(params) ?? 'null')}`,
  };
}

async function readCommittedChatIds(
  workspaceDir: string,
  worktreeId: string,
): Promise<string[]> {
  const file = `${worktreeId}.json`;
  const committed = await readCommittedChatIndexes({
    tabs: join(workspaceDir, 'chats', file),
    archives: join(workspaceDir, 'chat-archives', file),
    journal: join(workspaceDir, 'chat-journals', `${worktreeId}.jsonl`),
  });
  if (!committed) return [];
  return [
    ...committed.live.tabs.map((tab) => tab.id),
    ...committed.archive.archived.map((entry) => entry.tab.id),
  ];
}

async function collectMessages(
  rows: AsyncIterable<PersistedChatTab['messages'][number]>,
): Promise<PersistedChatTab['messages']> {
  const collected: PersistedChatTab['messages'] = [];
  for await (const message of rows) collected.push(message);
  return collected;
}

function sanitizeResumedTab(
  tabId: string,
  snapshotTab: PersistedChatTab,
  mode: CoreChatHistoryArchiveResumeParams['mode'],
  nowMs: number,
): PersistedChatTab {
  const title =
    mode === 'duplicate' ? `${snapshotTab.title} Copy` : snapshotTab.title;
  return {
    ...snapshotTab,
    id: tabId,
    title,
    createdAt: new Date(nowMs).toISOString(),
    transcript: undefined,
    transcriptWindow: undefined,
    transcriptLoaded: undefined,
    sdkSessionId: undefined,
    guessedSdkSessionId: undefined,
    claudeForkSessionOnNextSend: undefined,
    pendingPlanExit: undefined,
    pendingPlanExitRequestId: undefined,
    trackedPlanId: undefined,
    trackedPlanSource: undefined,
    trackedPlanReviewStatus: undefined,
    hasOutstandingProposal: undefined,
    latestRevisionNumber: undefined,
    readOnly: undefined,
    staleSessionDetected: undefined,
    sharedRun: undefined,
  };
}

function portableSelections(
  value:
    | PersistedChatTab['pluginSelections']
    | PersistedChatTab['disabledGlobalPluginSelections'],
): CoreChatHistoryArchiveResumedTab['pluginSelections'] {
  if (!isRecord(value)) return undefined;
  try {
    const parsed = CoreWorkspacePluginSelectionsSchema.safeParse(
      desktopSharedPluginSelectionsNormalizer(value),
    );
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function withPortableExtras(
  base: object,
  tab: PersistedChatTab,
): CoreChatHistoryArchiveResumedTab | undefined {
  const pluginSelections = portableSelections(tab.pluginSelections);
  const disabledGlobalPluginSelections = portableSelections(
    tab.disabledGlobalPluginSelections,
  );
  const version = tab.inheritedPluginDefaultsVersion;
  const parsed = CoreChatHistoryArchiveResumedTabSchema.safeParse({
    ...base,
    ...(pluginSelections ? { pluginSelections } : {}),
    ...(disabledGlobalPluginSelections
      ? { disabledGlobalPluginSelections }
      : {}),
    ...(typeof version === 'number' && Number.isInteger(version) && version >= 0
      ? { inheritedPluginDefaultsVersion: version }
      : {}),
  });
  return parsed.success ? parsed.data : undefined;
}

export function portableDaemonResumedTab(
  tab: PersistedChatTab,
): CoreChatHistoryArchiveResumedTab {
  const whole = portableDaemonArchivedTab(tab);
  const projected = whole && withPortableExtras(whole, tab);
  if (projected) return projected;
  const messages = tab.messages.filter((message) => {
    const single = portableDaemonArchivedTab({ ...tab, messages: [message] });
    return (
      single !== undefined && withPortableExtras(single, tab) !== undefined
    );
  });
  const rows = portableDaemonArchivedTab({ ...tab, messages });
  const partial = rows && withPortableExtras(rows, tab);
  if (partial) return partial;
  return CoreChatHistoryArchiveResumedTabSchema.parse({
    id: tab.id,
    title: tab.title,
    createdAt: tab.createdAt,
    messages: [],
  });
}

function initStorageError(error: unknown): CanopyOperationError {
  if (isChatScopeDeleting(error)) return standaloneScopeDeletingError(error);
  const refusal = chatStorageRefusalIn(error);
  if (refusal instanceof ChatScopePathEscapeError)
    return standaloneInvalidStateError(
      'The chat storage path is not confined to the data folder.',
      error,
    );
  if (refusal)
    return new CanopyOperationError(
      { ...daemonChatStandaloneUnavailable().payload },
      error,
    );
  if (error instanceof CanopyOperationError) {
    if (error.payload.retry.kind === 'after_refresh') return error;
    if (error.payload.kind === 'unavailable')
      return new CanopyOperationError(
        { ...daemonChatStandaloneUnavailable().payload },
        error,
      );
    return error;
  }
  return new CanopyOperationError(
    {
      kind: 'internal',
      message: 'The standalone chat workspace could not be initialized.',
      retry: { kind: 'never' },
    },
    error,
  );
}

function resumeStorageError(error: unknown): CanopyOperationError {
  if (isChatScopeDeleting(error)) return resumeScopeDeletingError(error);
  const refusal = chatStorageRefusalIn(error);
  if (refusal instanceof ChatScopePathEscapeError)
    return resumeInvalidStateError(
      'The archived chat path is not confined to the data folder.',
      error,
    );
  if (refusal) return resumeUnavailableError(error);
  if (error instanceof CanopyOperationError) {
    if (error.payload.kind === 'unavailable')
      return resumeUnavailableError(error);
    return error;
  }
  if (error instanceof InvalidStandaloneArchiveSnapshotError) {
    return resumeInvalidStateError(
      'The archived chat could not be loaded.',
      error,
    );
  }
  return new CanopyOperationError(
    {
      kind: 'internal',
      message: 'The archived chat could not be resumed.',
      retry: { kind: 'never' },
    },
    error,
  );
}

export function createDaemonChatStandaloneModule(
  options: DaemonChatStandaloneModuleOptions,
): RuntimeModule {
  const { dataRoot, admitScopeWrite } = options;
  const ownershipRows = options.ownershipRows ?? STORAGE_OWNERSHIP;
  const now = options.now ?? Date.now;
  const admission = {
    writerPrincipal: 'daemon' as const,
    ...(options.ownershipRows ? { ownershipRows: options.ownershipRows } : {}),
  };

  const resumeOutcomes = new KeyedOutcomes<CoreChatHistoryArchiveResumeResult>({
    forget: (error): boolean =>
      error instanceof CanopyOperationError &&
      (error.payload.kind === 'unavailable' ||
        error.payload.retry.kind === 'same_idempotency_key'),
    reusedError: resumeKeyReusedError,
  });

  async function pruneLegacyHistory(
    workspaceId: string,
    realRoot: string,
    cutoff: number,
  ): Promise<number> {
    let pruned = 0;
    const historyDir = join(
      dataRoot,
      'workspaces',
      workspaceId,
      'chat-history',
    );
    for (const chatId of await listHistoryChatIdsIn(historyDir)) {
      if (!isValidId(chatId)) continue;
      const segments = ['workspaces', workspaceId, 'chat-history', chatId];
      const confined = await assertNoSymlinkChain(
        dataRoot,
        segments,
        'directory',
        realRoot,
      ).catch(() => false);
      if (!confined) continue;
      const listing = await readHistoryArchiveListing(
        chatId,
        join(dataRoot, ...segments, 'conversation.json'),
      ).catch(() => null);
      const archivedAt = listing?.archivedAt;
      if (!archivedAt || !(new Date(archivedAt).getTime() < cutoff)) continue;
      assertStorageWriteAllowed('chat_history_legacy', 'daemon', ownershipRows);
      await rm(join(dataRoot, ...segments), { recursive: true, force: true });
      pruned += 1;
    }
    return pruned;
  }

  async function pruneUnifiedScope(
    repository: ChatStateV2Repository,
    workspaceDir: string,
    scope: ChatScopeKey,
    cutoff: number,
  ): Promise<number | undefined> {
    if (await isRetiringWorkEntry(dataRoot, scope).catch(() => true))
      return undefined;
    const confined = await assertDerivedChatStorageConfined(dataRoot, {
      workspaceId: scope.projectId,
      worktreeId: scope.worktreeId,
    })
      .then(() => true)
      .catch(() => false);
    if (!confined) return undefined;
    const catalog = await readScopeArchiveTimestamps(
      workspaceDir,
      scope.worktreeId,
    ).catch(() => null);
    const expirable = catalog?.some(
      (archive) => new Date(archive.archivedAt).getTime() < cutoff,
    );
    if (!expirable) return undefined;
    let removed = 0;
    await repository.transactWith(
      scope,
      (current) => {
        const mutations: ChatCoreMutation[] = [];
        for (const entry of current.archivesFile.archived) {
          if (new Date(entry.archivedAt).getTime() >= cutoff) continue;
          if (entry.tab.role === 'primary') continue;
          mutations.push({
            type: 'archive.removed',
            archiveEntryId: entry.tab.id,
            chatId: entry.tab.id,
          });
        }
        removed = mutations.length;
        return mutations;
      },
      { source: 'renderer-command' },
    );
    return removed;
  }

  async function handleInit(
    params: CoreChatStandaloneInitParams,
  ): Promise<CoreChatStandaloneInitResult> {
    if (isDaemonWorkflowChatScope(params.projectId, '')) {
      throw new CanopyOperationError({
        kind: 'permission_denied',
        message: 'Workflow assistant chats are not initialized here.',
        retry: { kind: 'never' },
      });
    }
    if (!isValidId(params.projectId)) {
      throw canopyInvalidArgumentError('Invalid chat project identifier.');
    }

    try {
      const workspaceId = await readCoworkWorkspaceId(
        dataRoot,
        params.projectId,
      );
      if (!isValidId(workspaceId)) {
        throw canopyInvalidArgumentError('Invalid chat project identifier.');
      }
      const realRoot = await realpath(dataRoot);
      const config = await readWorkspaceInitConfig(
        dataRoot,
        workspaceId,
        realRoot,
      );
      const homeScope: ChatScopeKey = {
        projectId: workspaceId,
        worktreeId: COWORK_HOME_WORKTREE_ID,
      };

      return await admitScopeWrite(homeScope, async () => {
        await ensureChatDirectories(
          dataRoot,
          workspaceId,
          realRoot,
          ownershipRows,
        );

        let prunedLegacyCount = 0;
        let prunedUnifiedCount = 0;
        const retentionDays = config.archiveRetentionDays;
        if (
          workspaceId !== STANDALONE_CHAT_PROJECT_ID &&
          typeof retentionDays === 'number' &&
          retentionDays > 0
        ) {
          const cutoff = now() - retentionDays * 24 * 60 * 60 * 1000;
          const repository = options.getRepository();
          prunedLegacyCount = await withHistoryWorkspaceQueue(
            dataRoot,
            workspaceId,
            () => pruneLegacyHistory(workspaceId, realRoot, cutoff),
          );

          if (repository) {
            const workspaceDir = join(dataRoot, 'workspaces', workspaceId);
            const entryIds = await readWorkEntryIdsSafe(
              dataRoot,
              workspaceId,
              realRoot,
            );
            const uniqueScopes = Array.from(
              new Set([...entryIds, COWORK_HOME_WORKTREE_ID]),
            );
            let admissions = 0;
            for (const worktreeId of uniqueScopes) {
              if (admissions >= MAX_ARCHIVE_RETENTION_ADMISSIONS_PER_INIT)
                break;
              const scope = { projectId: workspaceId, worktreeId };
              const prune = (): Promise<number | undefined> =>
                pruneUnifiedScope(repository, workspaceDir, scope, cutoff);
              let removed: number | undefined;
              try {
                removed =
                  worktreeId === COWORK_HOME_WORKTREE_ID
                    ? await prune()
                    : await admitScopeWrite(scope, prune);
              } catch (error) {
                if (isChatScopeDeleting(error) || chatStorageRefusalIn(error))
                  continue;
                throw error;
              }
              if (removed === undefined) continue;
              admissions += 1;
              prunedUnifiedCount += removed;
            }
          }
        }

        return {
          workspaceId,
          ...(config.workspaceType !== undefined
            ? { workspaceType: config.workspaceType }
            : {}),
          prunedLegacyCount,
          prunedUnifiedCount,
        };
      });
    } catch (error) {
      throw initStorageError(error);
    }
  }

  async function installResumedTab(
    repository: ChatStateV2Repository,
    workspaceId: string,
    destinationEntryId: string,
    tab: PersistedChatTab,
  ): Promise<void> {
    const destinationScope = {
      projectId: workspaceId,
      worktreeId: destinationEntryId,
    };
    await admitScopeWrite(destinationScope, async () => {
      await assertDerivedChatStorageConfined(dataRoot, {
        workspaceId,
        worktreeId: destinationEntryId,
      });
      if (await isRetiringWorkEntry(dataRoot, destinationScope)) {
        throw resumeScopeDeletingError();
      }
      const { tabsFile } = await repository.getState(destinationScope);
      const starter = tabsFile.tabs.find(
        (candidate) => candidate.id === tabsFile.activeTabId,
      );
      await repository.transactWith(
        destinationScope,
        (current, _, context) => {
          if (
            context.hasRemovedTab(tab.id) ||
            current.tabsFile.tabs.some(
              (candidate) => candidate.id === tab.id,
            ) ||
            current.archivesFile.archived.some(
              (entry) => entry.tab.id === tab.id,
            )
          )
            throw resumeInvalidStateError('The resumed chat ID is in use.');

          const mutations: ChatCoreMutation[] = [{ type: 'tab.created', tab }];
          const active = current.tabsFile.tabs.find(
            (candidate) => candidate.id === current.tabsFile.activeTabId,
          );
          if (
            starter &&
            active &&
            active.id === starter.id &&
            active.createdAt === starter.createdAt &&
            isEmptyStarterTab(active) &&
            !hasQueuedMessage(active.id, current) &&
            !mayHoldUnopenedMessage(context.turnLaunchAttempts, active.id)
          ) {
            mutations.push(
              { type: 'tab.removed', tabId: active.id },
              {
                type: 'tab.order_changed',
                tabIds: current.tabsFile.tabs.map((candidate) =>
                  candidate.id === active.id ? tab.id : candidate.id,
                ),
              },
            );
          }
          mutations.push({ type: 'tab.active_changed', activeTabId: tab.id });
          return mutations;
        },
        { source: 'import' },
      );
    });
  }

  async function hasInstalledCopy(
    workspaceId: string,
    realRoot: string,
    destinationEntryId: string | undefined,
    identity: ResumedTabIdentity,
  ): Promise<boolean> {
    const workspaceDir = join(dataRoot, 'workspaces', workspaceId);
    const readIds = async (worktreeId: string): Promise<string[]> => {
      await assertDerivedChatStorageConfined(dataRoot, {
        workspaceId,
        worktreeId,
      });
      return readCommittedChatIds(workspaceDir, worktreeId);
    };
    if (destinationEntryId !== undefined) {
      const ids = await readIds(destinationEntryId);
      if (ids.includes(identity.tabId)) return true;
      if (ids.some((id) => id.startsWith(identity.keyPrefix)))
        throw resumeKeyReusedError();
    }
    const others = (
      await readWorkEntryIdsSafe(dataRoot, workspaceId, realRoot)
    ).filter((entryId) => entryId !== destinationEntryId);
    for (let at = 0; at < others.length; at += RESUMED_COPY_READ_BATCH) {
      const batch = await Promise.all(
        others
          .slice(at, at + RESUMED_COPY_READ_BATCH)
          .map((entryId) => readIds(entryId).catch((): string[] => [])),
      );
      if (batch.flat().some((id) => id.startsWith(identity.keyPrefix)))
        throw resumeKeyReusedError();
    }
    return false;
  }

  async function readInstalledCopy(
    repository: ChatStateV2Repository,
    workspaceId: string,
    destinationEntryId: string,
    tabId: string,
  ): Promise<CoreChatHistoryArchiveResumeResult> {
    const scope = { projectId: workspaceId, worktreeId: destinationEntryId };
    return admitScopeWrite(scope, async () => {
      if (await isRetiringWorkEntry(dataRoot, scope))
        throw resumeScopeDeletingError();
      const { tabsFile } = await repository.getState(scope, {
        chatIds: [tabId],
        pageOnly: true,
      });
      const tab = tabsFile.tabs.find((candidate) => candidate.id === tabId);
      if (!tab)
        throw resumeInvalidStateError(
          'The resumed chat was archived or closed since.',
        );
      const messages = tab.transcript
        ? await repository.consumeTranscript(
            scope,
            tabId,
            true,
            collectMessages,
            { inlineDelegationChildren: true },
          )
        : tab.messages;
      return {
        tab: portableDaemonResumedTab({ ...tab, messages }),
        installed: true,
      };
    });
  }

  async function loadLegacyArchive(
    workspaceId: string,
    realRoot: string,
    chatId: string,
  ): Promise<PersistedChatTab | null> {
    const segments = ['workspaces', workspaceId, 'chat-history', chatId];
    const present = (): Promise<boolean> =>
      assertNoSymlinkChain(dataRoot, segments, 'directory', realRoot);
    if (!(await present())) return null;
    const homeScope = {
      projectId: workspaceId,
      worktreeId: COWORK_HOME_WORKTREE_ID,
    };
    return admitScopeWrite(homeScope, () =>
      withHistoryWorkspaceQueue(dataRoot, workspaceId, async () => {
        if (!(await present())) return null;
        const store = await migrateStandaloneHistorySnapshot(
          chatId,
          join(dataRoot, ...segments, 'conversation.json'),
          admission,
        );
        if (!store) return null;
        const state = await new ChatStateV2Backend(store, admission).state({
          chatIds: [chatId],
          pageOnly: true,
        });
        const tab = state.archivesFile.archived.find(
          (candidate) => candidate.tab.id === chatId,
        )?.tab;
        if (!tab) throw new InvalidStandaloneArchiveSnapshotError(chatId);
        if (!tab.transcript) return tab;
        const messages = await new ChatStateV2Backend(
          store,
          admission,
        ).consumeTranscript(chatId, true, collectMessages, {
          inlineDelegationChildren: true,
        });
        return { ...tab, messages };
      }),
    );
  }

  async function executeResume(
    params: CoreChatHistoryArchiveResumeParams,
    identity: ResumedTabIdentity,
  ): Promise<CoreChatHistoryArchiveResumeResult> {
    try {
      const workspaceId = await readCoworkWorkspaceId(
        dataRoot,
        params.projectId,
      );
      if (!isValidId(workspaceId)) {
        throw canopyInvalidArgumentError('Invalid chat project identifier.');
      }
      const repository = options.getRepository();
      if (!repository) throw resumeUnavailableError();

      const realRoot = await realpath(dataRoot);
      const sourceWorktreeId = archiveWorktreeId(params.projectId);

      if (
        (await hasInstalledCopy(
          workspaceId,
          realRoot,
          params.destinationEntryId,
          identity,
        )) &&
        params.destinationEntryId !== undefined
      )
        return await readInstalledCopy(
          repository,
          workspaceId,
          params.destinationEntryId,
          identity.tabId,
        );

      const legacyTab = await loadLegacyArchive(
        workspaceId,
        realRoot,
        params.chatId,
      );
      const isLegacy = legacyTab !== null;
      let snapshotTab = legacyTab ?? undefined;

      if (!snapshotTab) {
        const sourceScope = {
          projectId: workspaceId,
          worktreeId: sourceWorktreeId,
        };
        await assertDerivedChatStorageConfined(dataRoot, {
          workspaceId,
          worktreeId: sourceWorktreeId,
        });
        const unifiedState = await repository.getState(
          sourceScope,
          { chatIds: [params.chatId], pageOnly: true },
          { initializeIfMissing: false },
        );
        const unified = unifiedState.archivesFile.archived.find(
          (candidate) => candidate.tab.id === params.chatId,
        )?.tab;
        snapshotTab = unified?.transcript
          ? {
              ...unified,
              messages: await repository.consumeTranscript(
                sourceScope,
                params.chatId,
                true,
                collectMessages,
                { inlineDelegationChildren: true },
              ),
            }
          : unified;
      }
      if (!snapshotTab) {
        throw resumeNotFoundError();
      }

      const sanitized = sanitizeResumedTab(
        identity.tabId,
        snapshotTab,
        params.mode,
        now(),
      );
      const keep = keepFor(
        isLegacy ? params.legacyMcpChoices : params.mcpChoices,
      );
      const tab = keep(sanitized);
      const portable = portableDaemonResumedTab(tab);

      let installed = false;
      if (params.destinationEntryId !== undefined) {
        await installResumedTab(
          repository,
          workspaceId,
          params.destinationEntryId,
          tab,
        );
        installed = true;
      }

      return { tab: portable, installed };
    } catch (error) {
      throw resumeStorageError(error);
    }
  }

  return defineRuntimeModule({
    name: 'core.daemon.chat-standalone',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_CHAT_STANDALONE_INSTRUCTION_DEFINITIONS,
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        [INIT_OPERATION]: (params: CoreChatStandaloneInitParams) =>
          handleInit(params),
        [RESUME_OPERATION]: async (
          params: CoreChatHistoryArchiveResumeParams,
          context,
        ) => {
          if (
            isDaemonWorkflowChatScope(
              params.projectId,
              params.destinationEntryId ?? '',
            )
          ) {
            throw new CanopyOperationError({
              kind: 'permission_denied',
              message: 'Workflow assistant chats are not resumed here.',
              retry: { kind: 'never' },
            });
          }
          if (!isValidId(params.projectId)) {
            throw canopyInvalidArgumentError(
              'Invalid chat project identifier.',
            );
          }
          if (!isValidId(params.chatId)) {
            throw canopyInvalidArgumentError('Invalid chat identifier.');
          }
          if (
            params.destinationEntryId !== undefined &&
            !isValidId(params.destinationEntryId)
          ) {
            throw canopyInvalidArgumentError(
              'Invalid destination work entry identifier.',
            );
          }
          const key = context.metadata.idempotencyKey;
          if (!key) {
            throw canopyInvalidArgumentError(
              'An idempotency key is required to resume an archived chat.',
            );
          }
          return resumeOutcomes.run(context, params, () =>
            executeResume(
              params,
              resumedTabIdentity(context.caller.principalId, key, params),
            ),
          );
        },
      },
      streams: {},
    },
  });
}

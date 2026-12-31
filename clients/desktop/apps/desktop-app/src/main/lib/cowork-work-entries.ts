import { reportContainedFailure } from '../observability/contained-failure-reporter';
import { leftoverHarnessOf } from '@canopy/agent-transcript/lib/leftover-harness';
import { workEntryReuseFingerprint } from '@canopy/core-runtime/node/work-entries';
import type {
  CoreWorkEntryCreateParams,
  CoreWorkEntryCreateResult,
} from '@canopy/protocol/canopy-core';
import { assertCoworkChatRootPresent } from './cowork-folder-guard';
import {
  captureLocalBotEffectAdmission,
  resolveBotEffectTarget,
  runResolvedBotEffect,
  type BotEffectAdmission,
} from '../bots/bot-effect-admission';
import { DiscoveryError } from '../project-discovery/errors';
import { chatLastMessageRole } from './chat-last-message-role';
import { publishSidebarItemGroupsChanged } from './sidebar-item-groups';
import { ChatStorageV2 } from './chat-storage-v2';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { LegacyChatInput } from './legacy-chat-input';
import { loadLegacyChatMigrationSource } from '../services/chat-state-v2-repository';
import { dirname, join } from 'node:path';
import { CHAT_UNIT_LABEL } from '@canopy/protocol';
import {
  BOT_PROJECT_ID_PREFIX,
  isBotProjectId,
} from '@canopy/protocol/chat-targets';
import { normalizePluginSelections } from '@canopy/execution-engine/lib/plugin-selections-normalization';
import type {
  CoworkWorkEntriesFile,
  CoworkWorkEntryData,
  TaskCreator,
  CoworkWorkEntryChatSummary,
  CoworkWorkEntryMeta,
  CoworkWorkEntrySummary,
  ChatTabsFile,
  PersistedChatTab,
  PersistedChatMessage,
} from '@canopy/desktop-shared/types';
import type { BotStartHold } from '../bots/bot-work-limit';
import type { DeltaJournalCheckpointRotation } from '../services/chat-state-v2-backend';
import { readWorkspaceDefaultLayoutMode } from '@canopy/desktop-shared/node/lib/panel-layout-mode';
import {
  getDataDir,
  getWorktreeDataDir,
  getWorkspaceChatTabsFilePath,
  getWorkspaceChatArchivesFilePath,
  getWorkspaceChatJournalFilePath,
} from './paths';
import { withContainedFile } from '@canopy/core-runtime/node/path-safety';
import {
  CORE_PANEL_LAYOUT_WORKTREE_MAX_BYTES,
  CorePanelLayoutWorktreeRawSchema,
} from '@canopy/protocol/canopy-core';
import { peekElectronDaemonHost } from '../canopy-runtime/electron-daemon-access';
import {
  activateWorkEntryRegistryDurably,
  notifyWorkEntryListChanged,
  retireWorkEntryRegistryDurably,
  workEntryRepository,
  type WorkEntryRegistryWriteOptions,
} from './work-entry-repository';
import {
  EMPTY_WORK_ENTRIES_FILE,
  isWorkEntryData,
  parseWorkEntrySidebarSummary,
  parseWorkEntriesFile,
  readWorkEntrySidebarSummary,
  readWorkEntriesFile,
} from './cowork-work-entries-file';
import { deriveWorktreeChatBadgesSummary } from './chat-badge-sync';
import { workEntryChatsUnused } from './work-entry-reuse-chats';
import {
  isUnreadSessionChatScope,
  readSessionChatIds,
} from '../services/session-chat-scope-reads';
import { desktopChatReader, readChatSnapshot } from './chat-snapshot-reader';
import { resolveCoworkWorkspaceId } from './cowork-migration-map';
import { isErrnoException } from './type-guards';
import { validateId } from './validation';
import { IdentifierValidationError } from './identifier-validation-error';
import { NEW_ID_MAX_LENGTH } from './new-id-cap';
import { logMainProcessWarn } from './main-process-logging';
import { isWorkEntryWorkspace } from './workspace-registry';
import { panelLayoutPersistenceStore } from '../panels/persistence';
import { panelLayoutModePersistenceStore } from '../panels/layout-mode-persistence';

export {
  isWorkEntryData,
  parseWorkEntrySidebarSummary,
  parseWorkEntriesFile,
  readWorkEntrySidebarSummary,
  readWorkEntriesFile,
};

const EMPTY_FILE = EMPTY_WORK_ENTRIES_FILE;

export {
  notifyWorkEntryListChanged,
  onWorkEntryListChanged,
  setWorkEntryRegistryReconciler,
  type WorkEntryListChangeListener,
  type WorkEntryRegistryWriteOptions,
} from './work-entry-repository';

const summaryBackfills = new Map<string, Promise<CoworkWorkEntriesFile>>();
const strictSummaryBackfills = new Map<
  string,
  Promise<CoworkWorkEntriesFile>
>();
const liveSummaries = new Map<string, CoworkWorkEntrySummary>();
const LARGE_SUMMARY_BACKFILL_FILE_BYTES = 32 * 1024 * 1024;
const MAX_SUMMARY_BACKFILL_FILE_BYTES = 256 * 1024 * 1024;

function summaryCacheKey(workspaceId: string, entryId: string): string {
  return `${workspaceId}/${entryId}`;
}

function resolveWorkEntryWorkspaceId(projectId: string): string {
  return isBotProjectId(projectId)
    ? projectId
    : resolveCoworkWorkspaceId(projectId);
}

export async function workEntryRegistryExists(
  projectId: string,
): Promise<boolean> {
  return workEntryRepository.exists(resolveWorkEntryWorkspaceId(projectId));
}

export function probeWorkEntryRegistryInstalled(
  projectId: string,
): Promise<boolean> {
  const workspaceId = resolveWorkEntryWorkspaceId(projectId);
  return workEntryRepository.transact(workspaceId, () =>
    workEntryRepository.exists(workspaceId),
  );
}

export async function readWorkEntryRegistryRevision(
  workspaceId: string,
): Promise<string> {
  return (await workEntryRepository.readWithRevision(workspaceId)).revision;
}

export async function readWorkEntriesFileStrict(
  workspaceId: string,
): Promise<CoworkWorkEntriesFile> {
  return workEntryRepository.readStrict(workspaceId);
}

export async function readWorkEntryRegistryRowState(
  projectId: string,
  entryId: string,
): Promise<'present' | 'absent' | 'missing-registry'> {
  return workEntryRepository.rowState(
    resolveWorkEntryWorkspaceId(projectId),
    entryId,
  );
}

function isChatKindTab(tab: PersistedChatTab): boolean {
  return tab.kind !== 'file';
}

function lastMessageIso(tab: PersistedChatTab): string | undefined {
  const timestamp = tab.transcript
    ? tab.transcript.lastMessageAt
    : tab.messages[tab.messages.length - 1]?.timestamp;
  if (timestamp === undefined) return undefined;
  const ms = new Date(timestamp).getTime();
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function normalizeLabel(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed.toLowerCase() === 'new chat' ? undefined : trimmed;
}

function deriveEntryDisplay(tabs: PersistedChatTab[]): CoworkWorkEntrySummary {
  const chatTabs = tabs.filter(isChatKindTab);
  const activityMs = (tab: PersistedChatTab): number => {
    const last = lastMessageIso(tab);
    const iso = last ?? tab.createdAt;
    const ms = new Date(iso).getTime();
    return Number.isFinite(ms) ? ms : 0;
  };
  const byRecency = chatTabs
    .slice()
    .sort((a, b) => activityMs(b) - activityMs(a));
  const primary = byRecency[0];

  let lastMessageAt: string | undefined;
  for (const tab of chatTabs) {
    const iso = lastMessageIso(tab);
    if (iso && (!lastMessageAt || iso > lastMessageAt)) {
      lastMessageAt = iso;
    }
  }

  const sharedTab = byRecency.find((tab) => tab.sharedRun !== undefined);

  return {
    version: 1,
    title:
      normalizeLabel(primary?.customTitle) ??
      normalizeLabel(primary?.description) ??
      normalizeLabel(primary?.title) ??
      `New ${CHAT_UNIT_LABEL}`,
    ...(lastMessageAt ? { lastMessageAt } : {}),
    ...(primary?.providerType ? { providerType: primary.providerType } : {}),
    chatCount: chatTabs.length,
    ...(sharedTab?.sharedRun ? { sharedRun: sharedTab.sharedRun } : {}),
    chats: chatTabs.map((tab) => ({
      id: tab.id,
      title: tab.title || tab.description || `New ${CHAT_UNIT_LABEL}`,
      ...(tab.customTitle !== undefined
        ? { customTitle: tab.customTitle }
        : {}),
      ...(tab.description ? { description: tab.description } : {}),
      createdAt: tab.createdAt,
      lastMessageAt: lastMessageIso(tab) ?? tab.createdAt,
      lastMessageRole: chatLastMessageRole(tab),
      ...(tab.providerType ? { providerType: tab.providerType } : {}),
      ...(tab.executionHarness
        ? {
            executionHarness: tab.executionHarness,
            executionHarnessExplicitlyChosen:
              tab.executionHarnessExplicitlyChosen === true,
          }
        : {}),
      ...(tab.model ? { model: tab.model } : {}),
      ...(tab.claudeConnectorAvailability
        ? { claudeConnectorAvailability: tab.claudeConnectorAvailability }
        : {}),
      ...(tab.unread === true ? { unread: true } : {}),
      pluginSelections: normalizePluginSelections(tab.pluginSelections),
    })),
  };
}

export function deriveWorkEntrySummary(
  data: ChatTabsFile,
  sourceMtimeNs?: string,
): CoworkWorkEntrySummary {
  const display = deriveEntryDisplay(data.tabs);
  const { unreadChats } = deriveWorktreeChatBadgesSummary(data);
  return {
    ...display,
    ...(sourceMtimeNs ? { sourceMtimeNs } : {}),
    ...(unreadChats.length > 0 ? { unreadChats } : {}),
  };
}

function summariesEquivalent(
  left: CoworkWorkEntrySummary | undefined,
  right: CoworkWorkEntrySummary,
): boolean {
  return left !== undefined && JSON.stringify(left) === JSON.stringify(right);
}

function summaryForEntry(
  workspaceId: string,
  entry: CoworkWorkEntryData,
): CoworkWorkEntrySummary | undefined {
  return (
    liveSummaries.get(summaryCacheKey(workspaceId, entry.id)) ?? entry.summary
  );
}

function entryMetaFromSummary(
  workspaceId: string,
  entry: CoworkWorkEntryData,
  summary: CoworkWorkEntrySummary,
  options?: ListWorkEntriesOptions,
): CoworkWorkEntryMeta {
  const hasActiveChat =
    (options?.getActiveChatIds?.(workspaceId, entry.id).length ?? 0) > 0;
  return {
    id: entry.id,
    ...(entry.hasUserChanges === true ||
    normalizeLabel(entry.title) ||
    entry.pinned === true ||
    entry.status === 'done'
      ? { hasUserChanges: true }
      : {}),
    ...(entry.pinned === true ? { pinned: true } : {}),
    title: normalizeLabel(entry.title) ?? summary.title,
    createdAt: entry.createdAt,
    ...(entry.lastTouchedAt ? { lastTouchedAt: entry.lastTouchedAt } : {}),
    ...(entry.status ? { status: entry.status } : {}),
    ...(summary.lastMessageAt ? { lastMessageAt: summary.lastMessageAt } : {}),
    ...(summary.providerType ? { providerType: summary.providerType } : {}),
    chatCount: summary.chatCount,
    ...(summary.sharedRun ? { sharedRun: summary.sharedRun } : {}),
    ...(summary.unreadChats && summary.unreadChats.length > 0
      ? { unreadChats: summary.unreadChats }
      : {}),
    ...(hasActiveChat ? { hasActiveChat: true } : {}),
    ...(entry.createdBy ? { createdBy: entry.createdBy } : {}),
  };
}

export async function summarySourcePath(
  workspaceId: string,
  entryId: string,
): Promise<string> {
  return (await summarySource(workspaceId, entryId)).path;
}

async function summarySource(
  workspaceId: string,
  entryId: string,
): Promise<{ path: string; indexed: boolean }> {
  const legacy = getWorkspaceChatTabsFilePath(workspaceId, entryId);
  const store = new ChatStorageV2(dirname(dirname(legacy)), entryId);
  const format = await store.format();
  const journalFile =
    format === 'v3' || format === 'v4' ? await store.journalFile() : undefined;
  return journalFile
    ? { path: join(store.directory, journalFile), indexed: true }
    : format !== 'v1'
      ? { path: join(store.directory, 'live-index.json'), indexed: true }
      : { path: legacy, indexed: false };
}

async function withIndexedChatDetails(
  workspaceId: string,
  entryId: string,
  summary: CoworkWorkEntrySummary,
): Promise<CoworkWorkEntrySummary | undefined> {
  const legacy = getWorkspaceChatTabsFilePath(workspaceId, entryId);
  const { live } = await new ChatStorageV2(
    dirname(dirname(legacy)),
    entryId,
  ).indexes();
  if (
    (await summarySourceState(workspaceId, entryId, summary, true)) !==
    'missing_index_fields'
  )
    return undefined;
  const chats: CoworkWorkEntryChatSummary[] = [];
  for (const chat of summary.chats) {
    const tab = live.tabs.find((candidate) => candidate.id === chat.id);
    if (!tab) return undefined;
    chats.push({
      ...chat,
      executionHarness: tab.executionHarness,
      executionHarnessExplicitlyChosen:
        tab.executionHarnessExplicitlyChosen === true,
      lastMessageRole: tab.transcript.lastMessageRole,
      pluginSelections: normalizePluginSelections(tab.pluginSelections),
    });
  }
  return { ...summary, chats };
}

async function readLegacyCatalog(
  workspaceId: string,
  entryId: string,
  sourceMtimeNs: string,
): Promise<{ summary: CoworkWorkEntrySummary; hasArchives: boolean }> {
  const scratch = await mkdtemp(join(tmpdir(), 'canopy-chat-summary-'));
  let input: LegacyChatInput | undefined;
  try {
    input = await LegacyChatInput.create(scratch);
    const source = await loadLegacyChatMigrationSource(input, {
      tabs: getWorkspaceChatTabsFilePath(workspaceId, entryId),
      archives: getWorkspaceChatArchivesFilePath(workspaceId, entryId),
      journal: getWorkspaceChatJournalFilePath(workspaceId, entryId),
    });
    const tabs: PersistedChatTab[] = [];
    const roles = new Map<string, 'user' | 'assistant'>();
    let hasArchives = false;
    for await (const chat of source.chats) {
      if (chat.archive) {
        hasArchives = true;
        continue;
      }
      const projected: PersistedChatTab = { ...chat.metadata, messages: [] };
      delete projected.transcript;
      let last: PersistedChatMessage | undefined;
      let lastAssistant: PersistedChatMessage | undefined;
      let conversationalRole: 'user' | 'assistant' | undefined;
      for await (const message of chat.messages) {
        last = {
          id: message.id,
          role: message.role,
          timestamp: message.timestamp,
          blocks: [],
        };
        if (message.role === 'user' || message.role === 'assistant')
          conversationalRole = message.role;
        if (projected.unread && message.role === 'assistant') {
          const preview = deriveWorktreeChatBadgesSummary({
            version: 1,
            activeTabId: projected.id,
            tabs: [{ ...projected, messages: [message] }],
          }).unreadChats[0]?.preview;
          if (preview)
            lastAssistant = {
              ...last,
              blocks: [{ type: 'text', text: preview }],
            };
        }
      }
      if (lastAssistant) projected.messages.push(lastAssistant);
      if (last && last.id !== lastAssistant?.id) projected.messages.push(last);
      if (conversationalRole) roles.set(projected.id, conversationalRole);
      tabs.push(projected);
    }
    await source.assertUnchanged?.();
    const legacy = getWorkspaceChatTabsFilePath(workspaceId, entryId);
    if (
      (await new ChatStorageV2(
        dirname(dirname(legacy)),
        entryId,
      ).authority()) !== 'v1'
    )
      throw new Error('Chat storage changed during summary recovery');
    const summary = deriveWorkEntrySummary(
      { version: 1, activeTabId: source.index.activeTabId ?? '', tabs },
      sourceMtimeNs,
    );
    return {
      summary: {
        ...summary,
        chats: summary.chats.map((chat) => ({
          ...chat,
          lastMessageRole: roles.get(chat.id),
        })),
      },
      hasArchives,
    };
  } finally {
    await input?.close();
    await rm(scratch, { recursive: true, force: true });
  }
}

export interface WorkEntryChatCatalog {
  liveChatIds: string[];
  archives: Array<{ chatId: string; archivedAt: string }>;
}

export async function readWorkEntryChatCatalog(
  projectId: string,
  entryId: string,
): Promise<WorkEntryChatCatalog> {
  const workspaceId = resolveWorkEntryWorkspaceId(projectId);
  const legacy = getWorkspaceChatTabsFilePath(workspaceId, entryId);
  const store = new ChatStorageV2(dirname(dirname(legacy)), entryId);
  if ((await store.authority()) === 'v2') {
    const { live, archive } = await store.indexes();
    return {
      liveChatIds: live.tabs
        .filter((tab) => (tab.kind ?? 'chat') === 'chat')
        .map((tab) => tab.id),
      archives: archive.archived.map((entry) => ({
        chatId: entry.tab.id,
        archivedAt: entry.archivedAt,
      })),
    };
  }
  const scratch = await mkdtemp(join(tmpdir(), 'canopy-chat-catalog-'));
  let input: LegacyChatInput | undefined;
  try {
    input = await LegacyChatInput.create(scratch);
    const source = await loadLegacyChatMigrationSource(input, {
      tabs: legacy,
      archives: getWorkspaceChatArchivesFilePath(workspaceId, entryId),
      journal: getWorkspaceChatJournalFilePath(workspaceId, entryId),
    });
    const catalog: WorkEntryChatCatalog = { liveChatIds: [], archives: [] };
    for await (const chat of source.chats) {
      if (chat.archive) {
        catalog.archives.push({
          chatId: chat.metadata.id,
          archivedAt: chat.archive.archivedAt,
        });
      } else if ((chat.metadata.kind ?? 'chat') === 'chat') {
        catalog.liveChatIds.push(chat.metadata.id);
      }
    }
    await source.assertUnchanged?.();
    return catalog;
  } finally {
    await input?.close();
    await rm(scratch, { recursive: true, force: true });
  }
}

function tabsFileFromLiveIndex(
  live: Awaited<ReturnType<ChatStorageV2['indexes']>>['live'],
): ChatTabsFile {
  const { tabs, ...fields } = live;
  return {
    ...fields,
    version: 1,
    tabs: tabs.map((tab) => ({ ...tab, messages: [] })),
  };
}

async function deriveLegacySummary(
  workspaceId: string,
  entryId: string,
): Promise<CoworkWorkEntrySummary | undefined> {
  let fileBytes = 0;
  let sourceMtimeNs = '';
  try {
    const filePath = await summarySourcePath(workspaceId, entryId);
    const fileStats = await stat(filePath, { bigint: true });
    fileBytes = Number(fileStats.size);
    sourceMtimeNs = fileStats.mtimeNs.toString();
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      return deriveWorkEntrySummary(
        { version: 1, tabs: [], activeTabId: '' },
        'missing',
      );
    }
    reportContainedFailure('cowork.summary_source', error);
    return undefined;
  }
  if (fileBytes >= LARGE_SUMMARY_BACKFILL_FILE_BYTES) {
    logMainProcessWarn('Large cowork transcript summary backfill', {
      workspaceId,
      entryId,
      fileBytes,
      heapUsed: process.memoryUsage().heapUsed,
    });
  }
  if (fileBytes > MAX_SUMMARY_BACKFILL_FILE_BYTES) {
    logMainProcessWarn('Skipped oversized cowork transcript summary backfill', {
      workspaceId,
      entryId,
      fileBytes,
      maxBytes: MAX_SUMMARY_BACKFILL_FILE_BYTES,
    });
    return undefined;
  }
  try {
    const legacy = getWorkspaceChatTabsFilePath(workspaceId, entryId);
    const store = new ChatStorageV2(dirname(dirname(legacy)), entryId);
    if ((await store.authority()) === 'v1')
      return (await readLegacyCatalog(workspaceId, entryId, sourceMtimeNs))
        .summary;
    return deriveWorkEntrySummary(
      tabsFileFromLiveIndex((await store.indexes()).live),
      sourceMtimeNs,
    );
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      return deriveWorkEntrySummary(
        { version: 1, tabs: [], activeTabId: '' },
        'missing',
      );
    }
    reportContainedFailure('cowork.summary_backfill', error);
    return undefined;
  }
}

async function summarySourceState(
  workspaceId: string,
  entryId: string,
  summary: CoworkWorkEntrySummary,
  strict = false,
): Promise<
  'current' | 'stale' | 'missing_index_fields' | 'missing_harness_choice'
> {
  if (!summary.sourceMtimeNs) return 'stale';
  try {
    const source = await summarySource(workspaceId, entryId);
    const fileStats = await stat(source.path, { bigint: true });
    if (summary.sourceMtimeNs !== fileStats.mtimeNs.toString()) return 'stale';
    if (!strict && summary.backfillFailedAtMs !== undefined) {
      const elapsed = Date.now() - summary.backfillFailedAtMs;
      if (elapsed >= 0 && elapsed < 60_000) return 'current';
    }
    if (
      summary.chats.some(
        (chat) =>
          chat.executionHarnessExplicitlyChosen === undefined &&
          leftoverHarnessOf(chat) !== undefined,
      )
    )
      return source.indexed ? 'missing_index_fields' : 'missing_harness_choice';
    return source.indexed &&
      summary.chats.some((chat) => chat.pluginSelections === undefined)
      ? 'missing_index_fields'
      : 'current';
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      return summary.sourceMtimeNs === 'missing' ? 'current' : 'stale';
    }
    reportContainedFailure('cowork.summary_source_state', error);
    return strict ? 'stale' : 'current';
  }
}

async function hydratedSummary(
  workspaceId: string,
  entry: CoworkWorkEntryData,
  strict = false,
): Promise<CoworkWorkEntrySummary | undefined> {
  const summary = summaryForEntry(workspaceId, entry);
  const state = summary
    ? await summarySourceState(workspaceId, entry.id, summary, strict)
    : 'stale';
  if (summary && state === 'current') return summary;
  const indexed =
    summary && state === 'missing_index_fields'
      ? await withIndexedChatDetails(workspaceId, entry.id, summary).catch(
          (error) => {
            reportContainedFailure('cowork.indexed_chat_details', error);
            return undefined;
          },
        )
      : undefined;
  const refreshed =
    indexed ?? (await deriveLegacySummary(workspaceId, entry.id));
  if (
    refreshed &&
    (state === 'stale' || refreshed.sourceMtimeNs !== 'missing')
  ) {
    delete refreshed.backfillFailedAtMs;
    return refreshed;
  }
  if (strict) {
    if (
      summary &&
      state === 'missing_harness_choice' &&
      (await summarySourceState(workspaceId, entry.id, summary, true)) === state
    )
      return summary;
    return undefined;
  }
  if (!summary || state === 'stale') return summary;
  return { ...summary, backfillFailedAtMs: Date.now() };
}

async function hydrateMissingSummaries(
  workspaceId: string,
  file: CoworkWorkEntriesFile,
  strict = false,
): Promise<{
  file: CoworkWorkEntriesFile;
  changed: boolean;
  incomplete: boolean;
}> {
  let changed = false;
  let incomplete = false;
  const entries: CoworkWorkEntryData[] = [];
  for (const entry of file.entries) {
    const summary = await hydratedSummary(workspaceId, entry, strict);
    if (!summary || summary === entry.summary) {
      if (strict && !summary) incomplete = true;
      entries.push(entry);
      continue;
    }
    changed = true;
    entries.push({ ...entry, summary });
  }
  return {
    file: changed ? { ...file, entries } : file,
    changed,
    incomplete,
  };
}

async function backfillMissingSummaries(
  workspaceId: string,
  strict = false,
): Promise<CoworkWorkEntriesFile> {
  if (workEntryRepository.isRetired(workspaceId)) return EMPTY_FILE;
  const backfills = strict ? strictSummaryBackfills : summaryBackfills;
  const existing = backfills.get(workspaceId);
  if (existing) return existing;
  const backfill = workEntryRepository.transact(workspaceId, async (tx) => {
    const current = await tx.read();
    const hydrated = await hydrateMissingSummaries(
      workspaceId,
      current,
      strict,
    );
    if (hydrated.changed) {
      await tx.write(hydrated.file);
    }
    if (hydrated.incomplete)
      throw new Error('Incomplete Work Entry chat inventory');
    return hydrated.file;
  });
  backfills.set(workspaceId, backfill);
  try {
    return await backfill;
  } finally {
    if (backfills.get(workspaceId) === backfill) {
      backfills.delete(workspaceId);
    }
  }
}

async function entriesNeedSummaryHydration(
  workspaceId: string,
  file: CoworkWorkEntriesFile,
  strict = false,
): Promise<boolean> {
  for (const entry of file.entries) {
    const summary = summaryForEntry(workspaceId, entry);
    if (
      !summary ||
      (await summarySourceState(workspaceId, entry.id, summary, strict)) !==
        'current'
    ) {
      return true;
    }
  }
  return false;
}

async function waitForE2eWorkEntrySummaryGate(): Promise<void> {
  if (typeof __CANOPY_E2E__ === 'undefined' || !__CANOPY_E2E__) return;
  const directory = process.env.CANOPY_E2E_WORK_ENTRY_SUMMARY_GATE_DIR;
  if (!directory) return;
  const hold = join(directory, 'hold');
  const deadline = Date.now() + 120_000;
  let observed = false;
  try {
    for (;;) {
      try {
        await stat(hold);
      } catch (error) {
        if (isErrnoException(error) && error.code === 'ENOENT') return;
        throw error;
      }
      if (!observed) {
        await writeFile(join(directory, 'entered'), '1', 'utf8');
        observed = true;
      }
      if (Date.now() >= deadline)
        throw new Error('Work Entry summary test gate timed out');
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
  } finally {
    if (observed)
      await writeFile(join(directory, 'left'), '1', 'utf8').catch(
        () => undefined,
      );
  }
}

export async function syncWorkEntrySummaryFromWrite(
  projectId: string,
  entryId: string,
  data: ChatTabsFile,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  if (!isWorkEntryWorkspace(projectId)) return;
  const workspaceId = resolveWorkEntryWorkspaceId(projectId);
  if (workEntryRepository.isRetired(workspaceId)) return;
  let sourceMtimeNs: string;
  try {
    const fileStats = await stat(
      await summarySourcePath(workspaceId, entryId),
      { bigint: true },
    );
    sourceMtimeNs = fileStats.mtimeNs.toString();
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      sourceMtimeNs = 'missing';
    } else {
      logMainProcessWarn('Failed to inspect cowork Work Entry summary source', {
        workspaceId,
        entryId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }
  if (!isCurrent()) return;
  const summary = deriveWorkEntrySummary(data, sourceMtimeNs);
  const cacheKey = summaryCacheKey(workspaceId, entryId);
  liveSummaries.set(cacheKey, summary);
  try {
    await workEntryRepository.transact(workspaceId, async (tx) => {
      await waitForE2eWorkEntrySummaryGate();
      if (!isCurrent()) return;
      const file = await tx.read();
      if (!isCurrent()) return;
      const index = file.entries.findIndex((entry) => entry.id === entryId);
      if (
        index < 0 ||
        summariesEquivalent(file.entries[index]?.summary, summary)
      ) {
        return;
      }
      const entries = file.entries.slice();
      entries[index] = { ...entries[index], summary };
      const superseded = new Error('Work Entry summary superseded');
      try {
        await tx.write(
          { ...file, entries },
          {
            assertCanCommit: () => {
              if (!isCurrent()) throw superseded;
            },
          },
        );
      } catch (error) {
        if (error !== superseded) throw error;
      }
    });
    if (liveSummaries.get(cacheKey) === summary) {
      liveSummaries.delete(cacheKey);
    }
  } catch (error) {
    logMainProcessWarn('Failed to persist cowork Work Entry summary', {
      workspaceId,
      entryId,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

export async function refreshWorkEntrySummaryStamp(
  projectId: string,
  entryId: string,
  rotation: DeltaJournalCheckpointRotation,
): Promise<void> {
  if (!isWorkEntryWorkspace(projectId)) return;
  const workspaceId = resolveWorkEntryWorkspaceId(projectId);
  if (workEntryRepository.isRetired(workspaceId)) return;
  try {
    await workEntryRepository.transact(workspaceId, async (tx) => {
      const file = await tx.read();
      const index = file.entries.findIndex((entry) => entry.id === entryId);
      const entry = file.entries[index];
      if (entry?.summary?.sourceMtimeNs !== rotation.previousMtimeNs) return;
      const entries = file.entries.slice();
      entries[index] = {
        ...entry,
        summary: { ...entry.summary, sourceMtimeNs: rotation.mtimeNs },
      };
      await tx.write({ ...file, entries });
    });
  } catch (error) {
    logMainProcessWarn('Failed to refresh cowork Work Entry summary stamp', {
      workspaceId,
      entryId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function clearWorkEntrySummariesForWorkspace(
  workspaceId: string,
): Promise<void> {
  const pendingMutation = workEntryRepository.retire(workspaceId);
  const prefix = `${workspaceId}/`;
  liveSummaries.forEach((_summary, key) => {
    if (key.startsWith(prefix)) {
      liveSummaries.delete(key);
    }
  });
  const backfills = Promise.allSettled([
    summaryBackfills.get(workspaceId),
    strictSummaryBackfills.get(workspaceId),
  ]);
  if (pendingMutation) await pendingMutation;
  for (const result of await backfills) {
    if (result.status === 'rejected')
      reportContainedFailure('cowork.summary_cleanup', result.reason);
  }
}

export function retireWorkEntryWorkspaceDurably(
  workspaceId: string,
): Promise<void> {
  return retireWorkEntryRegistryDurably(workspaceId);
}

export async function activateWorkEntryWorkspace(
  workspaceId: string,
  options?: {
    readonly signal?: AbortSignal;
    readonly propagateDurableError?: boolean;
  },
): Promise<void> {
  const signal = options?.signal;
  if (signal?.aborted) throw new Error('App is closing');
  if (options?.propagateDurableError === true) {
    await activateWorkEntryRegistryDurably(workspaceId, signal, true);
    if (signal?.aborted) throw new Error('App is closing');
    workEntryRepository.activate(workspaceId);
    return;
  }
  workEntryRepository.activate(workspaceId);
  await activateWorkEntryRegistryDurably(workspaceId, signal).catch(
    (error: unknown) => {
      if (signal?.aborted) throw error;
      logMainProcessWarn('Failed to lift the Work Entry registry fence', {
        workspaceId,
        error: error instanceof Error ? error.message : String(error),
      });
    },
  );
}

export interface ListWorkEntriesOptions {
  getActiveChatIds?: (workspaceId: string, entryId: string) => string[];
}

async function deriveEntryMeta(
  workspaceId: string,
  entry: CoworkWorkEntryData,
  options?: ListWorkEntriesOptions,
): Promise<CoworkWorkEntryMeta> {
  const summary =
    summaryForEntry(workspaceId, entry) ??
    (await deriveLegacySummary(workspaceId, entry.id));
  return entryMetaFromSummary(
    workspaceId,
    entry,
    summary ?? {
      version: 1,
      title: `New ${CHAT_UNIT_LABEL}`,
      chatCount: 0,
      chats: [],
    },
    options,
  );
}

function entryRecencyMs(meta: CoworkWorkEntryMeta): number {
  const iso = meta.lastMessageAt ?? meta.createdAt;
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function parseDaemonRows(
  rows: readonly unknown[] | undefined,
): CoworkWorkEntriesFile | null {
  if (rows === undefined) return null;
  try {
    return parseWorkEntriesFile(JSON.stringify({ version: 1, entries: rows }));
  } catch {
    return null;
  }
}

export async function listWorkEntries(
  projectId: string,
  options?: ListWorkEntriesOptions & {
    strictRead?: boolean;
    rows?: readonly unknown[];
  },
): Promise<CoworkWorkEntryMeta[]> {
  const workspaceId = resolveWorkEntryWorkspaceId(projectId);
  let file = parseDaemonRows(options?.rows);
  file ??= await readWorkEntriesFile(workspaceId, {
    strict: options?.strictRead === true,
  });
  if (await entriesNeedSummaryHydration(workspaceId, file)) {
    file = await backfillMissingSummaries(workspaceId);
  }
  return file.entries.map((entry) =>
    entryMetaFromSummary(
      workspaceId,
      entry,
      summaryForEntry(workspaceId, entry) ?? {
        version: 1,
        title: `New ${CHAT_UNIT_LABEL}`,
        chatCount: 0,
        chats: [],
      },
      options,
    ),
  );
}

export async function readWorkEntryMeta(
  projectId: string,
  entryId: string,
): Promise<CoworkWorkEntryMeta | undefined> {
  const workspaceId = resolveWorkEntryWorkspaceId(projectId);
  const file = await readWorkEntriesFile(workspaceId, { strict: false });
  const entry = file.entries.find((candidate) => candidate.id === entryId);
  if (!entry) return undefined;
  return entryMetaFromSummary(
    workspaceId,
    entry,
    (await hydratedSummary(workspaceId, entry)) ?? {
      version: 1,
      title: `New ${CHAT_UNIT_LABEL}`,
      chatCount: 0,
      chats: [],
    },
  );
}

export interface WorkEntryChatSummaryListItem {
  entryId: string;
  title: string;
  order: number;
  pinned?: true;
  status?: 'done';
  createdAt: string;
  lastMessageAt?: string;
  lastTouchedAt?: string;
  chats: CoworkWorkEntryChatSummary[];
}

export async function listWorkEntryChatSummaries(
  projectId: string,
  options?: {
    strict?: boolean;
    strictRead?: boolean;
  },
): Promise<WorkEntryChatSummaryListItem[]> {
  const workspaceId = resolveWorkEntryWorkspaceId(projectId);
  let file = await readWorkEntriesFile(workspaceId, {
    strict: options?.strict === true || options?.strictRead === true,
  });
  if (await entriesNeedSummaryHydration(workspaceId, file, options?.strict)) {
    file = await backfillMissingSummaries(workspaceId, options?.strict);
  }
  return file.entries.map((entry, order): WorkEntryChatSummaryListItem => {
    const summary = summaryForEntry(workspaceId, entry);
    if (options?.strict && !summary)
      throw new Error('Incomplete Work Entry chat inventory');
    return {
      entryId: entry.id,
      title:
        normalizeLabel(entry.title) ??
        summary?.title ??
        `New ${CHAT_UNIT_LABEL}`,
      order,
      ...(entry.pinned === true ? { pinned: true } : {}),
      ...(entry.status === 'done' ? { status: 'done' } : {}),
      createdAt: entry.createdAt,
      ...(summary?.lastMessageAt
        ? { lastMessageAt: summary.lastMessageAt }
        : {}),
      ...(entry.lastTouchedAt ? { lastTouchedAt: entry.lastTouchedAt } : {}),
      chats: summary?.chats ?? [],
    };
  });
}

interface CreateWorkEntryOptions {
  title?: string;
  sidebarItemGroupId?: string;
  id?: string;
  createdAt?: string;
  seedPanelLayoutMode?: boolean;
  assertCanCommit?: () => void;
  botAdmission?: BotEffectAdmission;
  createdBy?: TaskCreator;
  botHold?: BotStartHold;
  skipEmptyEntryReuse?: boolean;
}

interface CreatedWorkEntry {
  entry: CoworkWorkEntryMeta;
  reusedExistingEmpty: boolean;
}

interface AlreadyProvisionedWorkEntry {
  alreadyProvisioned: true;
}

export function createWorkEntry(
  projectId: string,
  options: CreateWorkEntryOptions & { firstTask: true },
): Promise<CreatedWorkEntry | AlreadyProvisionedWorkEntry>;

export function createWorkEntry(
  projectId: string,
  options?: CreateWorkEntryOptions,
): Promise<CreatedWorkEntry>;
export async function createWorkEntry(
  projectId: string,
  options?: CreateWorkEntryOptions & { firstTask?: true },
): Promise<CreatedWorkEntry | AlreadyProvisionedWorkEntry> {
  const createdBy = options?.createdBy;
  if (createdBy === undefined) return createWorkEntryNow(projectId, options);
  const id = options?.id;
  if (id !== undefined) {
    const file = await workEntryRepository.readIfPresent(
      resolveWorkEntryWorkspaceId(projectId),
    );
    if (file?.entries.some((entry) => entry.id === id)) {
      try {
        return await createWorkEntryNow(projectId, options, 'replay-only');
      } catch (error) {
        if (!(error instanceof ReplayedEntryGoneError)) throw error;
      }
    }
  }
  const { admitBotStart } = await import('../bots/bot-work-limit');
  return admitBotStart(
    createdBy,
    () => createWorkEntryNow(projectId, options),
    options?.botHold,
  );
}

type WorkEntryPanelLayoutReuseCheck =
  | { readonly status: 'absent' }
  | { readonly status: 'present'; readonly layout: unknown }
  | { readonly status: 'unavailable' };

async function readWorkEntryPanelLayoutOfflineReadOnly(
  workspaceId: string,
  entryId: string,
): Promise<WorkEntryPanelLayoutReuseCheck> {
  const filePath = join(
    getWorktreeDataDir(workspaceId, entryId),
    'panel-layout.json',
  );
  try {
    const read = await withContainedFile(getDataDir(), filePath, async (fh) => {
      const info = await fh.stat();
      if (info.size > CORE_PANEL_LAYOUT_WORKTREE_MAX_BYTES) {
        return { status: 'unavailable' as const };
      }
      const chunks: Buffer[] = [];
      let total = 0;
      const buf = Buffer.allocUnsafe(
        Math.min(64 * 1024, CORE_PANEL_LAYOUT_WORKTREE_MAX_BYTES + 1),
      );
      for (;;) {
        const remaining = CORE_PANEL_LAYOUT_WORKTREE_MAX_BYTES + 1 - total;
        const toRead = Math.min(buf.length, remaining);
        const { bytesRead } = await fh.read(buf, 0, toRead, null);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > CORE_PANEL_LAYOUT_WORKTREE_MAX_BYTES) {
          return { status: 'unavailable' as const };
        }
        chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      }
      return {
        status: 'ok' as const,
        raw: Buffer.concat(chunks, total).toString('utf8'),
      };
    });
    if (read.status === 'unavailable') return { status: 'unavailable' };
    const parsed: unknown = JSON.parse(read.raw);
    const validated = CorePanelLayoutWorktreeRawSchema.safeParse(parsed);
    if (!validated.success) {
      return { status: 'unavailable' };
    }
    return { status: 'present', layout: validated.data };
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      return { status: 'absent' };
    }
    return { status: 'unavailable' };
  }
}

async function loadWorkEntryPanelLayoutForReuse(
  workspaceId: string,
  entryId: string,
): Promise<WorkEntryPanelLayoutReuseCheck> {
  if (peekElectronDaemonHost() !== undefined) {
    try {
      const result =
        await panelLayoutPersistenceStore.loadWorktreeLayoutWithState(
          workspaceId,
          entryId,
        );
      if (result.fileState === 'absent') {
        return { status: 'absent' };
      }
      if (result.fileState === 'present') {
        return { status: 'present', layout: result.layout };
      }
      return { status: 'unavailable' };
    } catch {
      return { status: 'unavailable' };
    }
  }
  return readWorkEntryPanelLayoutOfflineReadOnly(workspaceId, entryId);
}

async function startWorkEntryModeSeed(
  workspaceId: string,
  id: string,
): Promise<void> {
  const warn = (error: unknown): void => {
    logMainProcessWarn('Failed to seed cowork Work Entry panel layout mode', {
      workspaceId,
      entryId: id,
      error: error instanceof Error ? error.message : String(error),
    });
  };
  try {
    const mode = await readWorkspaceDefaultLayoutMode();
    void panelLayoutModePersistenceStore
      .initialize(workspaceId, id, mode)
      .catch(warn);
  } catch (error) {
    warn(error);
  }
}

async function inspectEmptyEntries(
  workspaceId: string,
  source: CoworkWorkEntriesFile,
  sidebarItemGroupId?: string,
): Promise<{ file: CoworkWorkEntriesFile; candidate?: CoworkWorkEntryMeta }> {
  const hydrated = await hydrateMissingSummaries(workspaceId, source);
  const file = hydrated.file;
  const emptyCandidates = file.entries
    .flatMap((entry) => {
      const summary = summaryForEntry(workspaceId, entry);
      if (
        !summary ||
        summary.chatCount > 1 ||
        entry.createdBy !== undefined ||
        entry.hasUserChanges === true ||
        normalizeLabel(entry.title) ||
        entry.pinned === true ||
        entry.status === 'done'
      )
        return [];
      return [
        {
          entry,
          summary,
          meta: entryMetaFromSummary(workspaceId, entry, summary),
        },
      ];
    })
    .sort((a, b) => entryRecencyMs(b.meta) - entryRecencyMs(a.meta))
    .filter(
      ({ meta }) =>
        meta.lastMessageAt === undefined &&
        (!sidebarItemGroupId || meta.pinned !== true),
    );
  for (const { entry, summary, meta: candidate } of emptyCandidates) {
    if (
      (await summarySourceState(workspaceId, entry.id, summary, true)) !==
      'current'
    )
      continue;
    const layoutCheck = await loadWorkEntryPanelLayoutForReuse(
      workspaceId,
      candidate.id,
    );
    if (layoutCheck.status === 'unavailable') {
      continue;
    }
    if (layoutCheck.status === 'present') {
      const { layout } = layoutCheck;
      if (
        typeof layout !== 'object' ||
        layout === null ||
        !('hasUserChanges' in layout) ||
        layout.hasUserChanges !== false
      ) {
        entry.hasUserChanges = true;
        continue;
      }
    }
    const legacyPath = getWorkspaceChatTabsFilePath(workspaceId, candidate.id);
    const store = new ChatStorageV2(dirname(dirname(legacyPath)), candidate.id);
    let empty: boolean;
    if ((await store.authority()) === 'v1') {
      const recovered = await readLegacyCatalog(workspaceId, candidate.id, '');
      empty =
        !recovered.hasArchives && recovered.summary.lastMessageAt === undefined;
    } else {
      empty = await workEntryChatsUnused(workspaceId, candidate.id);
    }
    if (empty) {
      return { file, candidate };
    }
  }
  return { file };
}

export async function inspectWorkEntryReuse(
  workspaceId: string,
  sidebarItemGroupId?: string,
): Promise<NonNullable<CoreWorkEntryCreateParams['reuseInspection']>> {
  const source = await readWorkEntriesFileStrict(workspaceId);
  const fingerprint = workEntryReuseFingerprint(source.entries);
  const { file, candidate } = await inspectEmptyEntries(
    workspaceId,
    source,
    sidebarItemGroupId,
  );
  return {
    fingerprint,
    ...(candidate && { emptyEntryId: candidate.id }),
    customizedEntryIds: file.entries
      .filter((row) => row.hasUserChanges)
      .map((row) => row.id)
      .slice(0, 10_000),
  };
}

export async function projectCreatedWorkEntry(
  workspaceId: string,
  result: CoreWorkEntryCreateResult,
): Promise<CoworkWorkEntryMeta> {
  const entry = await readWorkEntryMeta(workspaceId, result.entryId);
  if (!entry || entry.createdAt !== result.createdAt)
    throw new Error('Work Entry changed before it could be displayed.');
  if (!result.reusedExistingEmpty && !isBotProjectId(workspaceId))
    await startWorkEntryModeSeed(workspaceId, result.entryId);
  return entry;
}

export function forgetRemovedWorkEntry(
  workspaceId: string,
  entryId: string,
): void {
  liveSummaries.delete(summaryCacheKey(workspaceId, entryId));
  notifyWorkEntryListChanged(workspaceId);
}

class ReplayedEntryGoneError extends Error {}

async function createWorkEntryNow(
  projectId: string,
  options?: CreateWorkEntryOptions & { firstTask?: true },
  replay: 'create' | 'replay-only' = 'create',
): Promise<CreatedWorkEntry | AlreadyProvisionedWorkEntry> {
  const effectTarget = resolveBotEffectTarget({ projectId });
  if (effectTarget.kind === 'unresolved')
    throw new DiscoveryError('not_found', 'Task was not found.');
  const admission =
    effectTarget.kind === 'bot'
      ? (options?.botAdmission ?? captureLocalBotEffectAdmission()).withBot(
          effectTarget.botId,
        )
      : options?.botAdmission;
  const assertCanCommit = admission
    ? (): void => {
        admission.assertCurrent();
        options?.assertCanCommit?.();
      }
    : options?.assertCanCommit;
  const workspaceId = resolveWorkEntryWorkspaceId(projectId);
  await assertCoworkChatRootPresent(workspaceId, options?.id ?? 'home');
  const result = await workEntryRepository.transact(workspaceId, async (tx) => {
    assertCanCommit?.();
    const priorFile = await workEntryRepository.readIfPresent(workspaceId);
    if (
      options?.firstTask &&
      (priorFile?.firstTaskCommitted || priorFile?.entries.length)
    ) {
      assertCanCommit?.();
      return { alreadyProvisioned: true } satisfies AlreadyProvisionedWorkEntry;
    }
    let file = priorFile ?? EMPTY_FILE;

    if (
      !options?.title &&
      !options?.id &&
      options?.skipEmptyEntryReuse !== true
    ) {
      const inspection = await inspectEmptyEntries(
        workspaceId,
        file,
        options?.sidebarItemGroupId,
      );
      file = inspection.file;
      const candidate = inspection.candidate;
      if (candidate) {
        const reused = file.entries.find((entry) => entry.id === candidate.id);
        if (!reused)
          throw new Error('Empty Work Entry disappeared during inspection.');
        const row: CoworkWorkEntryData = {
          ...reused,
          lastTouchedAt: laterIso(reused.lastTouchedAt, new Date()),
        };
        delete row.status;
        await runResolvedBotEffect(effectTarget, admission, () =>
          tx.write(
            {
              ...file,
              entries: [
                row,
                ...file.entries.filter((entry) => entry.id !== row.id),
              ],
            },
            {
              sidebarItemGroupId: options?.sidebarItemGroupId,
              newItemId: row.id,
              assertCanCommit,
            },
          ),
        );
        const summary = summaryForEntry(workspaceId, row);
        return {
          entry: summary
            ? entryMetaFromSummary(workspaceId, row, summary)
            : candidate,
          reusedExistingEmpty: true,
          listChanged: true,
        };
      }
    }

    const id = options?.id ?? randomUUID();
    validateId(id, 'work entry id');
    if (id.length > NEW_ID_MAX_LENGTH)
      throw new IdentifierValidationError(
        `Invalid work entry id: must be at most ${String(NEW_ID_MAX_LENGTH)} characters`,
      );
    if (
      replay === 'replay-only' &&
      !file.entries.some((entry) => entry.id === id)
    )
      throw new ReplayedEntryGoneError('The planned work entry was removed.');
    if (file.entries.some((entry) => entry.id === id)) {
      const row = file.entries.find((entry) => entry.id === id) ?? {
        id,
        createdAt: new Date().toISOString(),
      };
      const existing = await deriveEntryMeta(workspaceId, row);
      options?.assertCanCommit?.();
      return { entry: existing, reusedExistingEmpty: true, listChanged: false };
    }

    const title = options?.title?.trim();
    const createdAt = options?.createdAt ?? new Date().toISOString();
    const row: CoworkWorkEntryData = {
      id,
      ...(title ? { title } : {}),
      createdAt,
      lastTouchedAt: createdAt,
      ...(options?.createdBy ? { createdBy: options.createdBy } : {}),
    };
    const emptySummary: CoworkWorkEntrySummary = {
      version: 1,
      title: `New ${CHAT_UNIT_LABEL}`,
      chatCount: 0,
      chats: [],
    };
    let installed = false;
    const restoreAbsence = priorFile === null && isBotProjectId(projectId);
    try {
      await runResolvedBotEffect(effectTarget, admission, () =>
        tx.write(
          {
            ...file,
            entries: [row, ...file.entries],
            ...(options?.firstTask ? { firstTaskCommitted: true } : {}),
          },
          {
            sidebarItemGroupId: options?.sidebarItemGroupId,
            newItemId: id,
            assertCanCommit,
          },
        ),
      );
      installed = true;
      assertCanCommit?.();
      if (
        !isBotProjectId(projectId) &&
        options?.seedPanelLayoutMode !== false
      ) {
        await startWorkEntryModeSeed(workspaceId, id);
      }
      assertCanCommit?.();
    } catch (error) {
      if (restoreAbsence) {
        if (installed || (await workEntryRepository.exists(workspaceId))) {
          try {
            await tx.removeRegistry();
          } catch (rollbackError) {
            throw new AggregateError(
              [error, rollbackError],
              'Work Entry create and registry rollback failed',
            );
          }
        }
      } else if (installed) await tx.write(file);
      throw error;
    }
    return {
      entry: entryMetaFromSummary(workspaceId, row, emptySummary),
      reusedExistingEmpty: false,
      listChanged: true,
    };
  });
  if ('alreadyProvisioned' in result) return { alreadyProvisioned: true };
  if (result.listChanged)
    await runResolvedBotEffect(effectTarget, admission, () =>
      notifyWorkEntryListChanged(workspaceId),
    );
  return {
    entry: result.entry,
    reusedExistingEmpty: result.reusedExistingEmpty,
  };
}

function laterIso(current: string | undefined, now: Date): string {
  const currentMs = current === undefined ? Number.NaN : Date.parse(current);
  return new Date(
    Number.isFinite(currentMs) ? Math.max(currentMs, now.getTime()) : now,
  ).toISOString();
}

export interface UpdateWorkEntryPatch {
  hasUserChanges?: true;
  title?: string | null;
  status?: 'active' | 'done';
  pinned?: boolean;
  lastTouchedAt?: string;
}

export async function withWorkEntryUpdateGuards<T>(
  workspaceId: string,
  entryId: string,
  patch: UpdateWorkEntryPatch,
  commit: (touchesActivity: boolean) => Promise<T>,
): Promise<T> {
  if (patch.title === undefined && patch.status === undefined)
    return commit(false);
  const { withWorkspaceTargetRuntimeStartReservation } =
    await import('./workspace-target-exclusion');
  return withWorkspaceTargetRuntimeStartReservation(
    workspaceId,
    entryId,
    async () => {
      const { withArchivedWorkspaceOperationLock } =
        await import('./archived-containers');
      return withArchivedWorkspaceOperationLock(workspaceId, () =>
        commit(true),
      );
    },
  );
}

export async function updateWorkEntry(
  projectId: string,
  entryId: string,
  patch: UpdateWorkEntryPatch,
): Promise<boolean> {
  const workspaceId = resolveWorkEntryWorkspaceId(projectId);
  return withWorkEntryUpdateGuards(
    workspaceId,
    entryId,
    patch,
    (touchesActivity) =>
      updateWorkEntryWithoutActivity(
        workspaceId,
        entryId,
        touchesActivity
          ? { ...patch, lastTouchedAt: new Date().toISOString() }
          : patch,
      ),
  );
}

async function updateWorkEntryWithoutActivity(
  workspaceId: string,
  entryId: string,
  patch: UpdateWorkEntryPatch,
): Promise<boolean> {
  if (
    patch.title === undefined &&
    patch.status === undefined &&
    patch.pinned === undefined &&
    patch.lastTouchedAt === undefined &&
    patch.hasUserChanges === undefined
  ) {
    return false;
  }
  return workEntryRepository.transact(workspaceId, async (tx) => {
    const file = await tx.read();
    let updated = false;
    const entries = file.entries.map((entry) => {
      if (entry.id !== entryId) return entry;
      if (
        patch.hasUserChanges === true &&
        entry.hasUserChanges === true &&
        patch.title === undefined &&
        patch.status === undefined &&
        patch.pinned === undefined &&
        patch.lastTouchedAt === undefined
      ) {
        return entry;
      }
      updated = true;
      const next: CoworkWorkEntryData = { ...entry };
      if (
        patch.hasUserChanges === true ||
        patch.title !== undefined ||
        patch.status !== undefined ||
        patch.pinned !== undefined
      ) {
        next.hasUserChanges = true;
      }
      if (patch.title !== undefined) {
        const trimmed = patch.title?.trim();
        if (trimmed) {
          next.title = trimmed;
        } else {
          delete next.title;
        }
      }
      if (patch.status !== undefined) {
        if (patch.status === 'done') {
          next.status = 'done';
        } else {
          delete next.status;
        }
      }
      if (patch.pinned === true) {
        next.pinned = true;
      } else if (patch.pinned === false) {
        delete next.pinned;
      }
      if (patch.lastTouchedAt !== undefined) {
        const timestamp = Date.parse(patch.lastTouchedAt);
        if (!Number.isFinite(timestamp)) {
          throw new Error('Invalid work entry lastTouchedAt');
        }
        const current = Date.parse(entry.lastTouchedAt ?? entry.createdAt);
        next.lastTouchedAt = new Date(
          Number.isFinite(current) ? Math.max(current, timestamp) : timestamp,
        ).toISOString();
      }
      return next;
    });
    if (!updated) return false;
    await tx.write({ ...file, entries });
    return true;
  });
}

export async function touchWorkEntry(
  projectId: string,
  entryId: string,
  touchedAt = new Date().toISOString(),
): Promise<void> {
  await updateWorkEntry(projectId, entryId, { lastTouchedAt: touchedAt });
}

export async function touchAllWorkEntries(
  projectId: string,
  touchedAt = new Date().toISOString(),
): Promise<void> {
  const timestamp = Date.parse(touchedAt);
  if (!Number.isFinite(timestamp)) {
    throw new Error('Invalid work entry lastTouchedAt');
  }
  const normalized = new Date(timestamp).toISOString();
  const workspaceId = resolveWorkEntryWorkspaceId(projectId);
  await workEntryRepository.transact(workspaceId, async (tx) => {
    const file = await tx.read();
    await tx.write({
      ...file,
      entries: file.entries.map((entry) => ({
        ...entry,
        lastTouchedAt: normalized,
      })),
    });
  });
}

export async function updateWorkEntryTitle(
  projectId: string,
  entryId: string,
  title: string | null,
): Promise<void> {
  await updateWorkEntry(projectId, entryId, { title });
}

export async function reorderWorkEntries(
  projectId: string,
  entryIds: string[],
): Promise<void> {
  const workspaceId = resolveCoworkWorkspaceId(projectId);
  const changed = await workEntryRepository.reorder(workspaceId, entryIds, {
    ifPresent: isBotProjectId(projectId),
  });
  if (changed) notifyWorkEntryListChanged(workspaceId);
}

export async function updateWorkEntryRegistry(
  projectId: string,
  updater: (entries: CoworkWorkEntryData[]) => Promise<CoworkWorkEntryData[]>,
  options?: WorkEntryRegistryWriteOptions,
): Promise<void> {
  const workspaceId = resolveWorkEntryWorkspaceId(projectId);
  let changed = false;
  await workEntryRepository.transact(workspaceId, async (tx) => {
    tx.assertAdmitted();
    const file = await tx.read();
    const entries = await updater(file.entries);
    tx.assertAdmitted();
    if (entries !== file.entries) {
      await tx.write({ ...file, entries }, options);
      changed = true;
    }
    try {
      await options?.afterWrite?.();
    } catch (error) {
      if (changed) tx.invalidateOnSettle();
      throw error;
    }
    tx.assertAdmitted();
    publishSidebarItemGroupsChanged(workspaceId);
  });
  if (changed) notifyWorkEntryListChanged(workspaceId);
}

function isBotFirstTaskId(projectId: string, entryId: string): boolean {
  return (
    isBotProjectId(projectId) &&
    entryId === `task-${projectId.slice(BOT_PROJECT_ID_PREFIX.length)}`
  );
}

export async function removeWorkEntryRow(
  projectId: string,
  entryId: string,
  options?: {
    readonly onlyIfUncustomized?: boolean;
    readonly removeChats?: () => Promise<void>;
    readonly onKept?: () => void;
  },
): Promise<void> {
  const workspaceId = resolveWorkEntryWorkspaceId(projectId);
  const onlyIfUncustomized = options?.onlyIfUncustomized === true;
  const removeChats = options?.removeChats;
  let removed = true;
  if (
    onlyIfUncustomized ||
    removeChats ||
    isBotFirstTaskId(projectId, entryId)
  ) {
    removed = await workEntryRepository.transact(workspaceId, async (tx) => {
      if (
        onlyIfUncustomized &&
        !(await workEntryRepository.readIfPresent(workspaceId))
      ) {
        return false;
      }
      const file = await tx.read();
      if (onlyIfUncustomized) {
        const row = file.entries.find((entry) => entry.id === entryId);
        if (row?.hasUserChanges === true) return false;
      }
      await removeChats?.();
      const entries = file.entries.filter((entry) => entry.id !== entryId);
      const changed = entries.length < file.entries.length;
      if (onlyIfUncustomized && !changed) return true;
      await tx.write({
        ...file,
        entries,
        ...(isBotFirstTaskId(projectId, entryId) && changed
          ? { firstTaskCommitted: true }
          : {}),
      });
      return true;
    });
  } else {
    await workEntryRepository.removeRow(workspaceId, entryId);
  }
  if (removed) {
    forgetRemovedWorkEntry(workspaceId, entryId);
  } else {
    options?.onKept?.();
  }
}

export async function appendWorkEntryRows(
  projectId: string,
  rows: CoworkWorkEntryData[],
): Promise<void> {
  const workspaceId = resolveWorkEntryWorkspaceId(projectId);
  const appended = await workEntryRepository.appendRows(workspaceId, rows);
  if (appended) notifyWorkEntryListChanged(workspaceId);
}

export async function appendWorkEntryRowsReportingInserted(
  projectId: string,
  rows: readonly CoworkWorkEntryData[],
): Promise<CoworkWorkEntryData[]> {
  let inserted: CoworkWorkEntryData[] = [];
  await updateWorkEntryRegistry(projectId, (entries) => {
    const present = new Set(entries.map((entry) => entry.id));
    const fresh: CoworkWorkEntryData[] = [];
    for (const row of rows) {
      if (present.has(row.id)) continue;
      present.add(row.id);
      fresh.push(row);
    }
    inserted = fresh;
    return Promise.resolve(fresh.length > 0 ? [...entries, ...fresh] : entries);
  });
  return inserted;
}

export async function removeInsertedWorkEntryRow(
  projectId: string,
  inserted: CoworkWorkEntryData,
): Promise<boolean> {
  const workspaceId = resolveWorkEntryWorkspaceId(projectId);
  let removed = false;
  await updateWorkEntryRegistry(
    projectId,
    (entries) => {
      removed = false;
      const row = entries.find((entry) => entry.id === inserted.id);
      if (
        !row ||
        row.createdAt !== inserted.createdAt ||
        row.lastTouchedAt !== inserted.lastTouchedAt ||
        JSON.stringify(row.createdBy) !== JSON.stringify(inserted.createdBy) ||
        row.hasUserChanges === true ||
        row.title !== inserted.title ||
        row.pinned !== inserted.pinned ||
        row.status !== inserted.status
      )
        return Promise.resolve(entries);
      removed = true;
      return Promise.resolve(
        entries.filter((entry) => entry.id !== inserted.id),
      );
    },
    {
      afterWrite: () => {
        if (removed)
          liveSummaries.delete(summaryCacheKey(workspaceId, inserted.id));
        return Promise.resolve();
      },
    },
  );
  return removed;
}

export async function listWorkEntryIds(projectId: string): Promise<string[]> {
  const workspaceId = resolveWorkEntryWorkspaceId(projectId);
  const file = await readWorkEntriesFile(workspaceId);
  return file.entries.map((entry) => entry.id);
}

export async function resolveWorkEntryForChat(
  projectId: string,
  chatId: string,
  options?:
    | { requireRegisteredEntry: string }
    | { requireRegistry: true }
    | { strict: boolean },
  progress?: { answered(): void },
): Promise<{ entryId: string | null; archivedInEntryId: string | null }> {
  const workspaceId = resolveWorkEntryWorkspaceId(projectId);
  const required =
    options && 'requireRegisteredEntry' in options
      ? options.requireRegisteredEntry
      : undefined;
  const strict = options !== undefined && 'strict' in options && options.strict;
  const present =
    required !== undefined ||
    (options !== undefined && 'requireRegistry' in options);
  const file = present
    ? await workEntryRepository.readIfPresent(workspaceId)
    : strict
      ? await readWorkEntriesFileStrict(workspaceId)
      : await readWorkEntriesFile(workspaceId);
  if (!file) throw new Error('The Work Entry registry is missing.');
  if (
    required !== undefined &&
    !file.entries.some((entry) => entry.id === required)
  )
    return { entryId: null, archivedInEntryId: null };

  const summarized = file.entries.find((entry) =>
    summaryForEntry(workspaceId, entry)?.chats.some(
      (chat) => chat.id === chatId,
    ),
  );
  const summarizedProjection = summarized
    ? summaryForEntry(workspaceId, summarized)
    : undefined;
  if (
    summarized &&
    summarizedProjection &&
    (await summarySourceState(
      workspaceId,
      summarized.id,
      summarizedProjection,
    )) !== 'stale'
  ) {
    return { entryId: summarized.id, archivedInEntryId: null };
  }

  const direct = file.entries.find((entry) => entry.id === chatId);
  const ordered = direct
    ? [direct, ...file.entries.filter((entry) => entry.id !== chatId)]
    : file.entries;

  let archivedInEntryId: string | null = null;
  let unread: { readonly error: unknown } | undefined;
  for (const entry of ordered) {
    let ids: Awaited<ReturnType<typeof readSessionChatIds>>;
    try {
      ids = await readSessionChatIds(workspaceId, entry.id);
    } catch (error) {
      progress?.answered();
      if (!unread || isUnreadSessionChatScope(error)) unread = { error };
      continue;
    }
    progress?.answered();
    const { live, archived } = ids;
    if (live.some((tab) => tab.id === chatId)) {
      return { entryId: entry.id, archivedInEntryId: null };
    }
    if (archived?.has(chatId)) archivedInEntryId ??= entry.id;
  }
  if (unread) throw unread.error;
  return { entryId: null, archivedInEntryId };
}

export async function workEntryHoldsChat(
  projectId: string,
  entryId: string,
  chatId: string,
): Promise<boolean> {
  const workspaceId = resolveWorkEntryWorkspaceId(projectId);
  const { live, archived } = await readSessionChatIds(workspaceId, entryId);
  return (
    live.some((tab) => tab.id === chatId) || archived?.has(chatId) === true
  );
}

const UNSTARTED_ROLLBACK_CHAT_READER = desktopChatReader(
  'work-entry-unstarted-rollback',
);

async function isWorkEntryChatScopeEmpty(
  workspaceId: string,
  entryId: string,
): Promise<boolean> {
  const snapshot = await readChatSnapshot(
    { projectId: workspaceId, worktreeId: entryId },
    UNSTARTED_ROLLBACK_CHAT_READER,
  );
  return !snapshot.tabs.items.length && !snapshot.archives.length;
}

export async function removeUnstartedWorkEntry(
  projectId: string,
  entryId: string,
  createdAt: string,
): Promise<void> {
  const workspaceId = resolveWorkEntryWorkspaceId(projectId);
  await workEntryRepository.removeIfUnstarted(workspaceId, entryId, createdAt, {
    isEmpty: () => isWorkEntryChatScopeEmpty(workspaceId, entryId),
    onRemoved: () => {
      liveSummaries.delete(summaryCacheKey(workspaceId, entryId));
      notifyWorkEntryListChanged(workspaceId);
    },
  });
}

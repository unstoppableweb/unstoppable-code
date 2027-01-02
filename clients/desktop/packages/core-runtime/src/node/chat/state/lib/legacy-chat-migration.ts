import {
  hasShutdownRecordForTurn,
  inferLegacyExecutionHarness,
  normalizeLegacyPluginSelections,
  RepositoryPortUnavailableError,
} from '../../host/repository/port';
import { warn } from '../../host/diagnostics/port';
import {
  hydrateChatTurnState,
  initialChatTurnState,
  serializeChatTurnState,
} from '@canopy/agent-transcript/turn';
import {
  FAIL_CLOSED_APPROVAL_MODE,
  normalizeApprovalRules,
} from '@canopy/protocol/approval-policy';
import type { PersistedChatTab } from '@canopy/agent-transcript/chat-state/types';
import type { PersistedChatMessage } from '@canopy/agent-transcript/chat-state/types';
import { iterateAsync } from '../../storage/cooperative-json';
import type { Stats } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, dirname, basename } from 'node:path';
import type {
  ArchivedChatsFile,
  ChatTabsFile,
  ChatJournalRecord,
  ChatCoreMutation,
  ChatRuntimeState,
  PersistedCommandReceipt,
} from '@canopy/agent-transcript/chat-state/types';
import {
  createEmptyArchivedChatsFile,
  createEmptyChatTabsFile,
  normalizeLegacyChatTabsFile,
  normalizeLegacyPersistedChatTab,
  persistedFileRevision,
} from '@canopy/agent-transcript/chat-state/persisted-chat-state';
import {
  applyMutation,
  ChatStateInvariantError,
  validateCanonicalChatState,
  type CanonicalChatState,
} from '../services/chat-state-reducer';
import { LegacyChatInput, type LegacyInputLocation } from './legacy-chat-input';
import {
  isArchivedSnapshot,
  isChatTabsSnapshot,
  repairLegacySnapshots,
} from './chat-state-snapshots';
import { isErrnoException } from '../../../type-guards';
import { isChatJournalRecord } from './chat-state-journal';
import {
  type ChatStorageV2,
  type ChatMigrationSource,
  type ChatMigrationEntry,
} from '../../storage/chat-storage-v2';
import {
  confinedFsFor,
  rethrowConfinementError,
} from '../../storage/confined-fs';
import type { StorageOwnershipRow } from '../../../../storage';
import {
  assertChatStorageWriteAllowed,
  type ChatStorageWriterPrincipal,
} from '../../../agent/hosting';
import { SettlementAnswerTracker } from '@canopy/agent-transcript/settlement';
import {
  buildPersistedTurnSettlement,
  collectPersistedSettlementEvidence,
  hasOpenPersistedChatTurn,
  settlePersistedInterruptedStream,
} from './persisted-chat-settle';

export interface LegacyChatScopePaths {
  tabs: string;
  archives: string;
  journal: string;
}

export interface LegacyChatRevisionGapRecovery {
  expectedRevision: number;
  foundRevision?: number;
  newestRevision: number;
  tabsRevision: number;
  archiveRevision: number;
  staleComponent: 'tabs' | 'archives' | 'journal';
  skippedMutationCount: number;
}

export interface LegacyChatMigrationSource extends ChatMigrationSource {
  revisionGapRecovery?: LegacyChatRevisionGapRecovery;
  unknownHarnessChatIds?: readonly string[];
  leftOutChatIds?: readonly string[];
}

export interface LegacyChatMigrationReport {
  revisionGapRecovery?: LegacyChatRevisionGapRecovery;
}

function retain(set: Set<string>, id: string, limit: number): void {
  set.delete(id);
  set.add(id);
  while (set.size > limit) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

async function normalizeMigrationTab(
  input: LegacyChatInput,
  tab: PersistedChatTab,
): Promise<boolean> {
  if (tab.pluginSelections)
    tab.pluginSelections = normalizeLegacyPluginSelections(
      tab.pluginSelections,
    );
  const last = await input.messages(tab.messages).last();
  if (!last) {
    if (tab.executionHarnessExplicitlyChosen !== true)
      delete tab.executionHarness;
  } else {
    try {
      tab.executionHarness ??= inferLegacyExecutionHarness({
        model: tab.model,
        providerType: tab.providerType,
        hasStarted: true,
      });
    } catch (error) {
      if (error instanceof RepositoryPortUnavailableError) throw error;
      return true;
    }
  }
  return false;
}

function statConfined(path: string): Promise<Stats> {
  return confinedFsFor(dirname(path)).stat(path);
}

async function exists(path: string): Promise<boolean> {
  try {
    await statConfined(path);
    return true;
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') return false;
    throw error;
  }
}

export async function inventoryLegacyFamilyFiles(
  paths: LegacyChatScopePaths,
): Promise<string[]> {
  const files = new Set(
    [paths.tabs, paths.archives, paths.journal].flatMap((path) => [
      path,
      path + '.bak',
    ]),
  );
  for (const path of [paths.tabs, paths.archives, paths.journal]) {
    try {
      for (const name of await confinedFsFor(dirname(path)).readdir(
        dirname(path),
      ))
        if (name.startsWith(basename(path) + '.'))
          files.add(join(dirname(path), name));
    } catch (error) {
      if (!(isErrnoException(error) && error.code === 'ENOENT')) throw error;
    }
  }
  return Array.from(files).sort();
}

const QUARANTINED_LEGACY_FILE = /\.unrecoverable-\d+$/;

interface LegacyJournalIndex {
  readonly records: Map<
    number,
    { fingerprint: string; location: LegacyInputLocation }
  >;
  readonly maxJournalRevision: number;
}

async function indexLegacyJournal(
  input: LegacyChatInput,
  journalPath: string,
  onNewRecord?: (record: ChatJournalRecord) => void,
): Promise<LegacyJournalIndex> {
  const records: LegacyJournalIndex['records'] = new Map();
  let maxJournalRevision = 0;
  try {
    for await (const record of input.journal(journalPath, true)) {
      const fingerprint = input.fingerprint(record);
      const existing = records.get(record.revision);
      if (existing && existing.fingerprint !== fingerprint)
        throw new Error(
          `Conflicting duplicate chat revision ${record.revision}`,
        );
      records.set(record.revision, {
        fingerprint,
        location: input.origin(record),
      });
      maxJournalRevision = Math.max(maxJournalRevision, record.revision);
      if (!existing) onNewRecord?.(record);
    }
  } catch (error) {
    if (!(isErrnoException(error) && error.code === 'ENOENT')) throw error;
  }
  return { records, maxJournalRevision };
}

interface LegacySnapshotTracking {
  unreadable(file: string): void;
  consumed(file: string): void;
  superseded(file: string): void;
}

async function readLegacySnapshot<T extends { revision?: number }>(
  input: LegacyChatInput,
  path: string,
  validate: (value: unknown) => value is T,
  empty: () => T,
  maxJournalRevision: number,
  track?: LegacySnapshotTracking,
): Promise<{ value: T; present: boolean }> {
  const read = async (
    file: string,
  ): Promise<{ value?: T; error?: unknown }> => {
    try {
      const value = await input.snapshot(file);
      if (!validate(value)) throw new Error(`Invalid legacy snapshot ${file}`);
      return { value };
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') return {};
      rethrowConfinementError(error);
      track?.unreadable(file);
      return { error };
    }
  };
  const primary = await read(path);
  const backup = await read(path + '.bak');
  if (!primary.value) {
    if (backup.value) {
      track?.consumed(path + '.bak');
      return { value: backup.value, present: true };
    }
    if (primary.error || backup.error)
      throw Object.assign(new Error('Unable to recover legacy chat snapshot'), {
        cause: primary.error ?? backup.error,
      });
    return { value: empty(), present: false };
  }
  if (
    backup.value &&
    persistedFileRevision(backup.value) >
      persistedFileRevision(primary.value) &&
    maxJournalRevision >= persistedFileRevision(backup.value)
  ) {
    track?.consumed(path + '.bak');
    track?.superseded(path);
    return { value: backup.value, present: true };
  }
  track?.consumed(path);
  if (backup.value) track?.superseded(path + '.bak');
  return { value: primary.value, present: true };
}

interface LegacyRevisionChain {
  readonly tabsRevision: number;
  readonly archiveRevision: number;
  readonly newestRevision: number;
  readonly staleComponent: LegacyChatRevisionGapRecovery['staleComponent'];
  readonly gap: { expected: number; found?: number } | undefined;
}

function planLegacyRevisionChain(
  tabs: { value: ChatTabsFile; present: boolean },
  archives: { value: ArchivedChatsFile; present: boolean },
  orderedJournalRevisions: readonly number[],
): LegacyRevisionChain {
  const tabsRevision = persistedFileRevision(tabs.value);
  const archiveRevision = persistedFileRevision(archives.value);
  const presentRevisions = [
    ...(tabs.present ? [tabsRevision] : []),
    ...(archives.present ? [archiveRevision] : []),
  ];
  let expected =
    (presentRevisions.length ? Math.min(...presentRevisions) : 0) + 1;
  let gap: { expected: number; found?: number } | undefined;
  for (const revision of orderedJournalRevisions) {
    if (revision < expected) continue;
    if (revision !== expected) gap ??= { expected, found: revision };
    expected = revision + 1;
  }
  const newestRevision = Math.max(tabsRevision, archiveRevision);
  const staleComponent: LegacyChatRevisionGapRecovery['staleComponent'] =
    tabs.present && archives.present && tabsRevision !== archiveRevision
      ? tabsRevision < archiveRevision
        ? 'tabs'
        : 'archives'
      : 'journal';
  if (!gap && staleComponent !== 'journal' && expected <= newestRevision)
    gap = { expected };
  return { tabsRevision, archiveRevision, newestRevision, staleComponent, gap };
}

function repairLegacyBaseState(
  tabs: ChatTabsFile,
  archives: ArchivedChatsFile,
): CanonicalChatState {
  const tabsFile = normalizeLegacyChatTabsFile(tabs);
  const archivesFile = {
    ...archives,
    archived: archives.archived.map((entry) => ({
      ...entry,
      tab: normalizeLegacyPersistedChatTab(entry.tab),
    })),
  };
  const inStep =
    persistedFileRevision(tabs) === persistedFileRevision(archives);
  return {
    tabsFile: repairLegacySnapshots(
      tabsFile,
      inStep ? archivesFile : createEmptyArchivedChatsFile(),
    ).tabsFile,
    archivesFile: repairLegacySnapshots(
      inStep ? tabsFile : createEmptyChatTabsFile(),
      archivesFile,
    ).archivesFile,
    runtimeByChatId: {},
  };
}

function orderAroundArchivedTabs(
  state: CanonicalChatState,
  mutation: Extract<ChatCoreMutation, { type: 'tab.order_changed' }>,
): Extract<ChatCoreMutation, { type: 'tab.order_changed' }> {
  const ordered = new Set(mutation.tabIds);
  const liveIds = state.tabsFile.tabs.map((tab) => tab.id);
  const omitted = new Set(liveIds.filter((id) => !ordered.has(id)));
  const archivedIds = new Set(
    state.archivesFile.archived.map((entry) => entry.tab.id),
  );
  if (
    omitted.size === 0 ||
    ordered.size !== mutation.tabIds.length ||
    ordered.size + omitted.size !== liveIds.length ||
    Array.from(omitted).some((id) => !archivedIds.has(id))
  )
    return mutation;
  const next = mutation.tabIds.values();
  return {
    ...mutation,
    tabIds: liveIds.map((id) =>
      omitted.has(id) ? id : (next.next().value ?? id),
    ),
  };
}

function dropReplacedCopy(
  state: CanonicalChatState,
  mutation: ChatCoreMutation,
): CanonicalChatState {
  if (mutation.type === 'archive.upserted') {
    const { id } = mutation.entry.tab;
    return state.tabsFile.tabs.some((tab) => tab.id === id)
      ? applyMutation(state, { type: 'tab.removed', tabId: id })
      : state;
  }
  if (mutation.type === 'tab.created') {
    const { id } = mutation.tab;
    return state.archivesFile.archived.some((entry) => entry.tab.id === id)
      ? applyMutation(state, {
          type: 'archive.removed',
          archiveEntryId: id,
          chatId: id,
        })
      : state;
  }
  return state;
}

function replayLegacyMutation(
  state: CanonicalChatState,
  mutation: ChatCoreMutation,
  joined: boolean,
  recovering: boolean,
): CanonicalChatState {
  if (!joined && recovering && mutation.type === 'tab.order_changed')
    return applyMutation(state, orderAroundArchivedTabs(state, mutation));
  if (joined && recovering)
    return applyMutation(dropReplacedCopy(state, mutation), mutation);
  if (joined || !mutation.type.startsWith('archive.'))
    return applyMutation(state, mutation);
  const { archivesFile } = applyMutation(
    { ...state, tabsFile: createEmptyChatTabsFile() },
    mutation,
  );
  return { ...state, archivesFile };
}

type RecordPlacement = 'open' | 'archived' | 'deleted';

function recordPlacements(
  mutations: readonly ChatCoreMutation[],
): Map<string, RecordPlacement> {
  const open = new Map<string, boolean>();
  const archived = new Map<string, boolean>();
  for (const mutation of mutations) {
    if (mutation.type === 'tab.created') open.set(mutation.tab.id, true);
    else if (mutation.type === 'tab.removed') open.set(mutation.tabId, false);
    else if (mutation.type === 'archive.upserted')
      archived.set(mutation.entry.tab.id, true);
    else if (mutation.type === 'archive.removed') {
      archived.set(mutation.chatId, false);
      archived.set(mutation.archiveEntryId, false);
    }
  }
  return new Map(
    [...open.keys(), ...archived.keys()].map((id) => [
      id,
      open.get(id) ? 'open' : archived.get(id) ? 'archived' : 'deleted',
    ]),
  );
}

function chatsWrittenOpen(mutation: ChatCoreMutation): readonly string[] {
  switch (mutation.type) {
    case 'message.upserted':
    case 'message.removed':
    case 'messages.replaced':
    case 'runtime.patched':
      return [mutation.chatId];
    case 'tab.metadata_patched':
      return [mutation.tabId];
    case 'tab.active_changed':
      return [mutation.activeTabId];
    case 'tab.order_changed':
      return mutation.tabIds;
    case 'pending_question.upserted':
      return [mutation.question.chatId];
    default:
      return [];
  }
}

function askAcrossLostRecord(
  state: CanonicalChatState,
  lostRevision: number,
  tabsRevision: number,
  archiveRevision: number,
): CanonicalChatState {
  const ask = (tab: PersistedChatTab): PersistedChatTab =>
    tab.kind === 'file'
      ? tab
      : {
          ...tab,
          approvalMode: FAIL_CLOSED_APPROVAL_MODE,
          ...(tab.sessionApprovalRules !== undefined && {
            sessionApprovalRules: normalizeApprovalRules(
              tab.sessionApprovalRules,
            ).filter((rule) => rule.behavior === 'deny'),
          }),
        };
  return {
    ...state,
    ...(lostRevision > tabsRevision && {
      tabsFile: { ...state.tabsFile, tabs: state.tabsFile.tabs.map(ask) },
    }),
    ...(lostRevision > archiveRevision && {
      archivesFile: {
        ...state.archivesFile,
        archived: state.archivesFile.archived.map((entry) => ({
          ...entry,
          tab: ask(entry.tab),
        })),
      },
    }),
  };
}

class RecoveredReplay {
  private previousRevision = 0;
  private lostRevision = 0;
  private readonly archivedAt = new Map<string, number>();

  constructor(
    private readonly tabsRevision: number,
    private readonly archiveRevision: number,
  ) {}

  reach(state: CanonicalChatState, revision: number): CanonicalChatState {
    const lost = revision > this.previousRevision + 1;
    this.previousRevision = revision;
    if (!lost) return state;
    this.lostRevision = revision - 1;
    return askAcrossLostRecord(
      state,
      this.lostRevision,
      this.tabsRevision,
      this.archiveRevision,
    );
  }

  finish(
    state: CanonicalChatState,
    newestRevision: number,
  ): CanonicalChatState {
    return newestRevision > this.previousRevision
      ? this.reach(state, newestRevision + 1)
      : state;
  }

  openWrittenChats(
    state: CanonicalChatState,
    revision: number,
    mutation: ChatCoreMutation,
    restored?: (chatId: string) => void,
  ): CanonicalChatState {
    if (revision <= this.tabsRevision || revision <= this.archiveRevision)
      return state;
    let next = state;
    for (const id of chatsWrittenOpen(mutation)) {
      const entry = next.archivesFile.archived.find(({ tab }) => tab.id === id);
      if (!entry || next.tabsFile.tabs.some((tab) => tab.id === id)) continue;
      const archivedAt = this.archivedAt.get(id) ?? this.archiveRevision;
      if (this.lostRevision <= Math.max(archivedAt, this.tabsRevision)) {
        if (mutation.type === 'runtime.patched') continue;
        throw new Error(
          `Record ${revision} writes to a chat that is archived, and no record is lost between`,
        );
      }
      next = applyMutation(
        applyMutation(next, {
          type: 'archive.removed',
          archiveEntryId: id,
          chatId: id,
        }),
        { type: 'tab.created', tab: entry.tab },
      );
      restored?.(id);
    }
    return next;
  }

  settle(
    state: CanonicalChatState,
    record: Pick<ChatJournalRecord, 'revision' | 'mutations'>,
  ): CanonicalChatState {
    const { revision } = record;
    let next = state;
    for (const [id, placement] of recordPlacements(record.mutations)) {
      if (
        placement !== 'open' &&
        revision > this.tabsRevision &&
        next.tabsFile.tabs.some((tab) => tab.id === id)
      )
        next = applyMutation(next, { type: 'tab.removed', tabId: id });
      if (revision <= this.archiveRevision) continue;
      if (placement === 'archived') this.archivedAt.set(id, revision);
      else
        next = applyMutation(next, {
          type: 'archive.removed',
          archiveEntryId: id,
          chatId: id,
        });
    }
    const { lastActiveEditableChatId, ...tabsFile } = next.tabsFile;
    return lastActiveEditableChatId === undefined ||
      tabsFile.tabs.some(
        (tab) =>
          tab.id === lastActiveEditableChatId &&
          tab.kind !== 'file' &&
          tab.readOnly !== true,
      )
      ? next
      : { ...next, tabsFile };
  }
}

function joinLegacyComponents(
  state: CanonicalChatState,
  newer: 'tabs' | 'archives',
): CanonicalChatState {
  const archivedIds = new Set(
    state.archivesFile.archived.map((entry) => entry.tab.id),
  );
  const { tabsFile, archivesFile } = repairLegacySnapshots(
    newer === 'tabs'
      ? state.tabsFile
      : {
          ...state.tabsFile,
          tabs: state.tabsFile.tabs.filter((tab) => !archivedIds.has(tab.id)),
        },
    state.archivesFile,
  );
  const liveIds = new Set(tabsFile.tabs.map((tab) => tab.id));
  return {
    tabsFile,
    archivesFile,
    runtimeByChatId: Object.fromEntries(
      Object.entries(state.runtimeByChatId).filter(([chatId]) =>
        liveIds.has(chatId),
      ),
    ),
  };
}

function overlapsArchives(state: CanonicalChatState): boolean {
  const archivedIds = new Set(
    state.archivesFile.archived.map((entry) => entry.tab.id),
  );
  return state.tabsFile.tabs.some((tab) => archivedIds.has(tab.id));
}

function rebuildsMissingFamily(
  tabs: { present: boolean },
  archives: { present: boolean },
  orderedJournalRevisions: readonly number[],
  newestRevision: number,
): boolean {
  const [first] = orderedJournalRevisions;
  return (
    tabs.present !== archives.present &&
    first !== undefined &&
    first <= newestRevision
  );
}

function noteNamedChats(
  chatIds: Set<string>,
  mutations: readonly ChatCoreMutation[],
  staleTurn: (chatId: string) => boolean,
): void {
  for (const mutation of mutations)
    if (mutation.type !== 'runtime.patched' || !staleTurn(mutation.chatId))
      for (const id of chatsWrittenOpen(mutation)) chatIds.add(id);
  for (const [id, placement] of recordPlacements(mutations))
    if (placement === 'deleted') chatIds.delete(id);
    else chatIds.add(id);
}

function chatsLeftOut(
  namedChatIds: ReadonlySet<string>,
  fileTabIds: ReadonlySet<string>,
  state: CanonicalChatState,
): string[] {
  const placed = new Set([
    ...fileTabIds,
    ...state.tabsFile.tabs.map((tab) => tab.id),
    ...state.archivesFile.archived.map((entry) => entry.tab.id),
  ]);
  return Array.from(namedChatIds).filter((id) => !placed.has(id));
}

export async function loadLegacyChatMigrationSource(
  input: LegacyChatInput,
  paths: LegacyChatScopePaths,
  options: { readonly asStored?: boolean } = {},
): Promise<LegacyChatMigrationSource> {
  const evidence = new Set<string>();
  const inventory = (): Promise<string[]> => inventoryLegacyFamilyFiles(paths);
  const sourceFiles = await inventory();
  for (const file of sourceFiles)
    if (
      ![paths.tabs, paths.archives, paths.journal].some(
        (path) => file === path || file === path + '.bak',
      )
    )
      evidence.add(file);
  const fingerprints = async (): Promise<string[]> =>
    Promise.all(
      (await inventory()).map(async (path) => {
        try {
          const value = await confinedFsFor(dirname(path)).stat(path, {
            bigint: true,
          });
          return `${path}:${value.dev}:${value.ino}:${value.size}:${value.mtimeNs}:${value.ctimeNs}`;
        } catch (error) {
          if (isErrnoException(error) && error.code === 'ENOENT')
            return `${path}:missing`;
          throw error;
        }
      }),
    );
  const sourceFingerprints = await fingerprints();
  const lifecycle = new Map<
    string,
    { type: 'tab.created' | 'tab.removed'; revision: number; index: number }
  >();
  const lifecycleEvents: Array<{
    id: string;
    type: 'tab.created' | 'tab.removed';
    revision: number;
    index: number;
  }> = [];
  const receipts = new Map<string, PersistedCommandReceipt>();
  const mutationIds = new Set<string>();
  const removedTabIds = new Set<string>();
  const removedArchiveEntryIds = new Set<string>();
  const removedMessageIds = new Set<string>();
  const removedMessageKeys = new Set<string>();
  const { records, maxJournalRevision } = await indexLegacyJournal(
    input,
    paths.journal,
    (record) => {
      record.mutations.forEach((mutation, index) => {
        if (mutation.type === 'tab.created')
          lifecycleEvents.push({
            id: mutation.tab.id,
            type: mutation.type,
            revision: record.revision,
            index,
          });
        if (mutation.type === 'tab.removed')
          lifecycleEvents.push({
            id: mutation.tabId,
            type: mutation.type,
            revision: record.revision,
            index,
          });
      });
    },
  );

  const consumed = new Set<string>();
  const superseded = new Set<string>();
  const track: LegacySnapshotTracking = {
    unreadable: (file) => evidence.add(file),
    consumed: (file) => consumed.add(file),
    superseded: (file) => superseded.add(file),
  };
  const tabsSnapshot = await readLegacySnapshot(
    input,
    paths.tabs,
    isChatTabsSnapshot,
    createEmptyChatTabsFile,
    maxJournalRevision,
    track,
  );
  const archivesSnapshot = await readLegacySnapshot(
    input,
    paths.archives,
    isArchivedSnapshot,
    createEmptyArchivedChatsFile,
    maxJournalRevision,
    track,
  );
  const ordered = Array.from(records.keys()).sort((a, b) => a - b);
  const { tabsRevision, archiveRevision, newestRevision, staleComponent, gap } =
    planLegacyRevisionChain(tabsSnapshot, archivesSnapshot, ordered);
  const quarantined = sourceFiles.some((file) =>
    QUARANTINED_LEGACY_FILE.test(file),
  );
  const rebuilding = rebuildsMissingFamily(
    tabsSnapshot,
    archivesSnapshot,
    ordered,
    newestRevision,
  );
  const recovering = gap !== undefined || quarantined || rebuilding;
  const recovery = recovering
    ? new RecoveredReplay(tabsRevision, archiveRevision)
    : undefined;
  const fileTabIds = new Set(
    tabsSnapshot.value.tabs.flatMap(({ id, kind }) =>
      kind === 'file' ? [id] : [],
    ),
  );
  const namedChatIds = new Set([
    ...tabsSnapshot.value.tabs.map(({ id }) => id),
    ...archivesSnapshot.value.archived.map(({ tab }) => tab.id),
  ]);
  let state: CanonicalChatState = repairLegacyBaseState(
    tabsSnapshot.value,
    archivesSnapshot.value,
  );
  const newer = tabsRevision > archiveRevision ? 'tabs' : 'archives';
  let joined = tabsRevision === archiveRevision;
  for (const tab of state.tabsFile.tabs) {
    if (tab.kind === 'file') continue;
    const last = await input.messages(tab.messages).last();
    state.runtimeByChatId[tab.id] = {
      status: 'idle',
      queuedMessageIds: [],
      turn: serializeChatTurnState(initialChatTurnState()),
      ...(last ? { lastActivityAt: last.timestamp } : {}),
    };
  }
  let skippedMutationCount = 0;
  const keepSources = async (): Promise<void> => {
    for (const path of [paths.tabs, paths.archives, paths.journal])
      for (const file of [path, path + '.bak']) {
        try {
          await statConfined(file);
          evidence.add(file);
        } catch (error) {
          if (!(isErrnoException(error) && error.code === 'ENOENT'))
            throw error;
        }
      }
  };
  if (recovering) await keepSources();
  const joinComponents = async (): Promise<void> => {
    if (overlapsArchives(state)) await keepSources();
    state = joinLegacyComponents(state, newer);
    joined = true;
  };
  const readRecord = async (revision: number): Promise<ChatJournalRecord> => {
    const descriptor = records.get(revision);
    if (!descriptor) throw new Error('Missing legacy journal record location');
    const value = await input.snapshot(paths.journal, descriptor.location);
    if (
      !isChatJournalRecord(value) ||
      input.fingerprint(value) !== descriptor.fingerprint
    )
      throw new Error('Legacy journal changed during migration');
    return value;
  };
  for (const event of lifecycleEvents.sort(
    (a, b) => a.revision - b.revision || a.index - b.index,
  )) {
    const prior = lifecycle.get(event.id);
    if (event.type === 'tab.removed' || !prior || prior.type === 'tab.removed')
      lifecycle.set(event.id, event);
  }
  for (const revision of ordered) {
    if (recovery) state = recovery.reach(state, revision);
    if (!joined && revision > newestRevision) await joinComponents();
    const record = await readRecord(revision);
    retain(mutationIds, record.mutationId, 4096);
    if (record.commandResult) {
      receipts.delete(record.commandResult.commandId);
      receipts.set(record.commandResult.commandId, record.commandResult);
      while (receipts.size > 256) {
        const oldest = receipts.keys().next().value;
        if (oldest === undefined) break;
        receipts.delete(oldest);
      }
    }
    noteNamedChats(
      namedChatIds,
      record.mutations,
      (chatId) => lifecycle.get(chatId)?.type === 'tab.removed',
    );
    for (const mutation of record.mutations) {
      if (mutation.type === 'tab.created' && mutation.tab.kind === 'file')
        fileTabIds.add(mutation.tab.id);
      if (mutation.type === 'tab.removed')
        retain(removedTabIds, mutation.tabId, 1024);
      if (mutation.type === 'archive.removed')
        retain(removedArchiveEntryIds, mutation.archiveEntryId, 1024);
      if (mutation.type === 'message.removed') {
        retain(removedMessageIds, mutation.messageId, 1024);
        retain(
          removedMessageKeys,
          JSON.stringify([mutation.chatId, mutation.messageId]),
          1024,
        );
      }
      if (mutation.type === 'messages.replaced')
        for (const id of mutation.removedMessageIds) {
          retain(removedMessageIds, id, 1024);
          retain(
            removedMessageKeys,
            JSON.stringify([mutation.chatId, id]),
            1024,
          );
        }
    }
    for (const [index, mutation] of Array.from(record.mutations.entries())) {
      if (recovery)
        state = recovery.openWrittenChats(
          state,
          revision,
          mutation,
          (chatId) => {
            const boundary = lifecycle.get(chatId);
            if (!boundary || boundary.revision < revision)
              lifecycle.set(chatId, {
                type: 'tab.created',
                revision,
                index: -1,
              });
          },
        );
      if (mutation.type === 'runtime.patched') {
        const boundary = lifecycle.get(mutation.chatId);
        if (
          boundary
            ? boundary.type === 'tab.removed' ||
              revision < boundary.revision ||
              (revision === boundary.revision && index <= boundary.index)
            : !state.tabsFile.tabs.some((tab) => tab.id === mutation.chatId)
        )
          continue;
      } else if (
        revision <=
        (mutation.type.startsWith('archive.') ? archiveRevision : tabsRevision)
      )
        continue;
      if (
        mutation.type === 'message.upserted' ||
        mutation.type === 'message.removed'
      ) {
        const tab = state.tabsFile.tabs.find(
          (tab) => tab.id === mutation.chatId,
        );
        if (!tab) {
          if (recovering) {
            skippedMutationCount += 1;
            continue;
          }
          throw new Error(`Message targets unknown chat ${mutation.chatId}`);
        }
        const list = input.messages(tab.messages);
        if (mutation.type === 'message.upserted')
          await list.upsert(mutation.message);
        else list.remove(mutation.messageId);
      } else {
        const messages = transcriptArray(mutation);
        if (messages && input.messages(messages).duplicateIds)
          throw new Error('Duplicate message ids in legacy journal mutation');
        try {
          state = replayLegacyMutation(state, mutation, joined, recovering);
        } catch (error) {
          if (!(recovering && error instanceof ChatStateInvariantError))
            throw error;
          skippedMutationCount += 1;
        }
      }
    }
    if (recovery) state = recovery.settle(state, record);
    if (joined) validateCanonicalChatState(state);
  }
  if (recovery) state = recovery.finish(state, newestRevision);
  if (!joined) await joinComponents();
  const leftOutChatIds = chatsLeftOut(namedChatIds, fileTabIds, state);
  if (leftOutChatIds.length > 0) await keepSources();
  const unknownHarnessChatIds: string[] = [];
  if (!options.asStored)
    for (const tab of [
      ...state.tabsFile.tabs,
      ...state.archivesFile.archived.map((entry) => entry.tab),
    ])
      if (await normalizeMigrationTab(input, tab))
        unknownHarnessChatIds.push(tab.id);
  for (const [chatId, runtime] of Object.entries(state.runtimeByChatId)) {
    const turn = hydrateChatTurnState(runtime.turn) ?? initialChatTurnState();
    state = applyMutation(state, {
      type: 'runtime.patched',
      chatId,
      runtime: { ...runtime, turn: serializeChatTurnState(turn) },
    });
  }
  validateCanonicalChatState(state);
  const interrupted = new Set<string>();
  const interruptedRuntimes = new Map<string, ChatRuntimeState>();
  const completedAt = Date.now();
  for (const [chatId, runtime] of Object.entries(
    options.asStored ? {} : state.runtimeByChatId,
  )) {
    if (
      ![
        'queued',
        'starting',
        'streaming',
        'awaiting_input',
        'completing',
      ].includes(runtime.status) &&
      !runtime.queuedMessageIds.length &&
      !hasOpenPersistedChatTurn(runtime.turn)
    )
      continue;
    interrupted.add(chatId);
    interruptedRuntimes.set(chatId, runtime);
    const tab = state.tabsFile.tabs.find(
      (candidate) => candidate.id === chatId,
    );
    const answer = new SettlementAnswerTracker(
      runtime.activeTurn?.userMessageId ??
        hydrateChatTurnState(runtime.turn)?.current?.userMessageId,
    );
    const evidence = tab
      ? await collectPersistedSettlementEvidence(
          input.messages(tab.messages).iterate(),
          completedAt,
          answer,
        )
      : [];
    const settlement = await buildPersistedTurnSettlement(
      chatId,
      evidence,
      runtime,
      completedAt,
      [],
      tab,
      {
        endsInAnswer: answer.endsInAnswer,
        pendingQuestion: (state.tabsFile.pendingQuestions ?? []).some(
          (question) =>
            question.chatId === chatId && question.delivery !== 'async',
        ),
        terminalActive:
          tab?.claudeTerminal !== undefined &&
          ['running', 'starting'].includes(tab.claudeTerminal.turnState),
        hasShutdownRecord: (userMessageId) =>
          hasShutdownRecordForTurn(chatId, userMessageId),
      },
    );
    for (const mutation of settlement.mutations)
      if (mutation.type !== 'message.upserted')
        state = applyMutation(state, mutation);
  }
  const revision =
    Math.max(tabsRevision, archiveRevision, maxJournalRevision) +
    (interrupted.size ? 1 : 0);
  const {
    tabs: _tabs,
    version: _version,
    revision: _revision,
    ...index
  } = state.tabsFile;
  void _tabs;
  void _version;
  void _revision;
  return {
    revision,
    ...(gap
      ? {
          revisionGapRecovery: {
            expectedRevision: gap.expected,
            ...(gap.found !== undefined ? { foundRevision: gap.found } : {}),
            newestRevision,
            tabsRevision,
            archiveRevision,
            staleComponent,
            skippedMutationCount,
          },
        }
      : {}),
    ...(unknownHarnessChatIds.length ? { unknownHarnessChatIds } : {}),
    ...(leftOutChatIds.length ? { leftOutChatIds } : {}),
    evidence: Array.from(evidence),
    optionalEvidence: [
      ...superseded,
      ...((await exists(`${paths.journal}.bak`))
        ? [`${paths.journal}.bak`]
        : []),
    ],
    hasOldFiles: sourceFingerprints.some((file) => !file.endsWith(':missing')),
    consumedSources: [
      ...consumed,
      ...((await exists(paths.journal)) ? [paths.journal] : []),
    ],
    assertUnchanged: async (): Promise<void> => {
      const current = await fingerprints();
      if (
        current.length !== sourceFingerprints.length ||
        current.some((value, index) => value !== sourceFingerprints[index])
      )
        throw new Error('Legacy source changed during migration');
    },
    index: { ...index, runtimeByChatId: state.runtimeByChatId },
    recovery: {
      receipts: Array.from(receipts.values()),
      mutationIds: Array.from(mutationIds),
      removedTabIds: Array.from(removedTabIds),
      removedArchiveEntryIds: Array.from(removedArchiveEntryIds),
      removedMessageIds: Array.from(removedMessageIds),
      ...(removedMessageKeys.size > 0
        ? { removedMessageKeys: Array.from(removedMessageKeys) }
        : {}),
    },
    chats: iterateAsync(
      (function* (): Generator<ChatMigrationEntry> {
        for (const tab of state.tabsFile.tabs) {
          const { messages, ...metadata } = tab;
          const rows = (): AsyncGenerator<PersistedChatMessage> =>
            input.messages(messages).iterate();
          yield {
            metadata,
            messages: interrupted.has(tab.id)
              ? settlePersistedInterruptedStream(
                  rows,
                  completedAt,
                  interruptedRuntimes.get(tab.id),
                )
              : rows(),
          };
        }
        for (const entry of state.archivesFile.archived) {
          const { tab, ...archive } = entry;
          const { messages, ...metadata } = tab;
          yield {
            metadata,
            archive,
            messages: input.messages(messages).iterate(),
          };
        }
      })(),
    ),
  };
}

function transcriptArray(
  mutation: ChatCoreMutation,
): ChatTabsFile['tabs'][number]['messages'] | undefined {
  if (mutation.type === 'tab.created') return mutation.tab.messages;
  if (mutation.type === 'archive.upserted') return mutation.entry.tab.messages;
  if (mutation.type === 'messages.replaced') return mutation.messages;
  return undefined;
}

export class SealedChatScopeLegacyFileError extends Error {
  override readonly name = 'SealedChatScopeLegacyFileError';
}

async function assertNoLegacyChatFiles(
  paths: LegacyChatScopePaths,
): Promise<void> {
  for (const path of [paths.tabs, paths.archives, paths.journal].flatMap(
    (primary) => [primary, `${primary}.bak`],
  )) {
    try {
      await confinedFsFor(dirname(path)).lstat(path);
    } catch (error) {
      if (isErrnoException(error) && error.code === 'ENOENT') continue;
      throw error;
    }
    throw new SealedChatScopeLegacyFileError(
      'A workflow assistant chat scope has an unexpected legacy chat file',
    );
  }
}

export function emptyChatMigrationSource(): ChatMigrationSource {
  const tabs = createEmptyChatTabsFile();
  return {
    revision: 0,
    index: {
      activeTabId: tabs.activeTabId,
      runtimeByChatId: {},
    },
    recovery: {
      receipts: [],
      mutationIds: [],
      removedTabIds: [],
      removedArchiveEntryIds: [],
      removedMessageIds: [],
    },
    consumedSources: [],
    hasOldFiles: false,
    chats: (async function* (): AsyncGenerator<ChatMigrationEntry> {})(),
  };
}

export async function readLegacyChatTabsMetadata(
  paths: LegacyChatScopePaths,
  options: { readonly sealed?: boolean } = {},
): Promise<ChatTabsFile> {
  if (options.sealed) {
    await assertNoLegacyChatFiles(paths);
    return createEmptyChatTabsFile();
  }
  const candidates = [paths.tabs, paths.archives, paths.journal].flatMap(
    (primary) => [primary, `${primary}.bak`],
  );
  let anyPresent = false;
  for (const file of candidates) {
    if (await exists(file)) {
      anyPresent = true;
      break;
    }
  }
  if (!anyPresent) return createEmptyChatTabsFile();

  const input = LegacyChatInput.createMetadataOnly();
  const { records, maxJournalRevision } = await indexLegacyJournal(
    input,
    paths.journal,
  );
  const tabsSnapshot = await readLegacySnapshot(
    input,
    paths.tabs,
    isChatTabsSnapshot,
    createEmptyChatTabsFile,
    maxJournalRevision,
  );
  const archivesSnapshot = await readLegacySnapshot(
    input,
    paths.archives,
    isArchivedSnapshot,
    createEmptyArchivedChatsFile,
    maxJournalRevision,
  );
  const ordered = Array.from(records.keys()).sort((a, b) => a - b);
  const { tabsRevision, archiveRevision, newestRevision, gap } =
    planLegacyRevisionChain(tabsSnapshot, archivesSnapshot, ordered);
  const recovering =
    gap !== undefined ||
    rebuildsMissingFamily(
      tabsSnapshot,
      archivesSnapshot,
      ordered,
      newestRevision,
    ) ||
    (await inventoryLegacyFamilyFiles(paths)).some((file) =>
      QUARANTINED_LEGACY_FILE.test(file),
    );
  const recovery = recovering
    ? new RecoveredReplay(tabsRevision, archiveRevision)
    : undefined;
  let state = repairLegacyBaseState(tabsSnapshot.value, archivesSnapshot.value);
  const newer = tabsRevision > archiveRevision ? 'tabs' : 'archives';
  let joined = tabsRevision === archiveRevision;

  for (const revision of ordered) {
    if (recovery) state = recovery.reach(state, revision);
    if (!joined && revision > newestRevision) {
      state = joinLegacyComponents(state, newer);
      joined = true;
    }
    const descriptor = records.get(revision);
    if (!descriptor) continue;
    const value = await input.snapshot(paths.journal, descriptor.location);
    if (
      !isChatJournalRecord(value) ||
      input.fingerprint(value) !== descriptor.fingerprint
    )
      throw new Error('Legacy journal changed during metadata read');
    for (const mutation of value.mutations) {
      if (recovery)
        state = recovery.openWrittenChats(state, revision, mutation);
      if (mutation.type === 'runtime.patched') continue;
      if (
        revision <=
        (mutation.type.startsWith('archive.') ? archiveRevision : tabsRevision)
      )
        continue;
      if (
        mutation.type === 'message.upserted' ||
        mutation.type === 'message.removed'
      ) {
        if (
          !recovering &&
          !state.tabsFile.tabs.some((tab) => tab.id === mutation.chatId)
        )
          throw new Error(`Message targets unknown chat ${mutation.chatId}`);
        continue;
      }
      try {
        state = replayLegacyMutation(state, mutation, joined, recovering);
      } catch (error) {
        if (!(recovering && error instanceof ChatStateInvariantError))
          throw error;
      }
    }
    if (recovery) state = recovery.settle(state, value);
  }
  if (recovery) state = recovery.finish(state, newestRevision);
  if (!joined) state = joinLegacyComponents(state, newer);
  const revision = Math.max(tabsRevision, archiveRevision, maxJournalRevision);
  return {
    ...state.tabsFile,
    revision,
  };
}

const LOGGED_CHAT_IDS_MAX = 50;
const LOGGABLE_CHAT_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

function loggableChatIds(chatIds: readonly unknown[]): {
  chatIds: string[];
  count: number;
} {
  return {
    chatIds: chatIds
      .filter(
        (id): id is string =>
          typeof id === 'string' && LOGGABLE_CHAT_ID.test(id),
      )
      .slice(0, LOGGED_CHAT_IDS_MAX),
    count: chatIds.length,
  };
}

export const CHAT_MIGRATION_SCRATCH_PREFIX = '.chat-migration-';

export async function migrateLegacyChatScope(
  store: ChatStorageV2,
  paths: LegacyChatScopePaths,
  options: {
    retainLegacy?: boolean;
    writerPrincipal?: ChatStorageWriterPrincipal;
    ownershipRows?: readonly StorageOwnershipRow[];
    scratchParent?: string;
  } = {},
): Promise<LegacyChatMigrationReport> {
  let scratch: string | undefined;
  let input: LegacyChatInput | undefined;
  let revisionGapRecovery: LegacyChatRevisionGapRecovery | undefined;
  let unknownHarnessChatIds: readonly string[] | undefined;
  let leftOutChatIds: readonly string[] | undefined;
  if (store.sealing.sealed) await assertNoLegacyChatFiles(paths);
  try {
    await store.migrate(
      async () => {
        if (store.sealing.sealed) {
          await assertNoLegacyChatFiles(paths);
          return emptyChatMigrationSource();
        }
        assertChatStorageWriteAllowed(
          options.writerPrincipal ?? 'electron_main',
          options.ownershipRows,
        );
        await mkdir(dirname(dirname(paths.tabs)), { recursive: true });
        scratch = await mkdtemp(
          join(
            options.scratchParent ?? dirname(dirname(paths.tabs)),
            CHAT_MIGRATION_SCRATCH_PREFIX,
          ),
        );
        input = await LegacyChatInput.create(scratch);
        const source = await loadLegacyChatMigrationSource(input, paths);
        revisionGapRecovery = source.revisionGapRecovery;
        unknownHarnessChatIds = source.unknownHarnessChatIds;
        leftOutChatIds = source.leftOutChatIds;
        return source;
      },
      (step) => {
        if (step === 'manifest' && leftOutChatIds)
          warn(
            '[chat] Legacy chats left out of a recovered scope',
            loggableChatIds(leftOutChatIds),
          );
        return Promise.resolve();
      },
      options,
    );
    if (unknownHarnessChatIds)
      warn('[chat] Legacy chats migrated without a known harness', {
        chatIds: unknownHarnessChatIds,
      });
    return revisionGapRecovery ? { revisionGapRecovery } : {};
  } finally {
    await input?.close();
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
}

export interface LegacyStoredChat {
  readonly tab: PersistedChatTab;
  readonly archivedAt?: string;
}

const LEGACY_READ_MAX_BYTES = 64 * 1024 * 1024;

async function assertReadableInMemory(
  paths: LegacyChatScopePaths,
): Promise<void> {
  let total = 0;
  for (const path of [
    paths.tabs,
    `${paths.tabs}.bak`,
    paths.archives,
    `${paths.archives}.bak`,
    paths.journal,
  ])
    try {
      total += (await statConfined(path)).size;
    } catch (error) {
      if (!(isErrnoException(error) && error.code === 'ENOENT')) throw error;
    }
  if (total > LEGACY_READ_MAX_BYTES)
    throw new Error(
      `Legacy chats are too large to read in memory (${total} bytes).`,
    );
}

export async function* readLegacyChats(
  paths: LegacyChatScopePaths,
): AsyncGenerator<LegacyStoredChat> {
  await assertReadableInMemory(paths);
  const input = LegacyChatInput.createInMemory(LEGACY_READ_MAX_BYTES);
  try {
    const source = await loadLegacyChatMigrationSource(input, paths, {
      asStored: true,
    });
    for await (const { metadata, archive, messages } of source.chats) {
      const read: PersistedChatMessage[] = [];
      for await (const message of messages) read.push(message);
      yield {
        tab: { ...metadata, messages: read },
        ...(archive && { archivedAt: archive.archivedAt }),
      };
    }
    await source.assertUnchanged?.();
  } finally {
    await input.close();
  }
}

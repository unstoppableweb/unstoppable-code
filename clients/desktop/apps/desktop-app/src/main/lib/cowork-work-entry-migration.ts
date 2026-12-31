import { createHash } from 'node:crypto';
import { lstat, rm } from 'node:fs/promises';
import {
  AgentSessionRuntimeNotConfiguredError,
  anyChatTurnLivenessProbe,
  chatCloseBlockReason,
  hasLiveChatProviderSession,
} from '@canopy/core-runtime/node/agent/session';
import {
  COWORK_HOME_WORKTREE_ID,
  IPC_CHANNELS,
  type ChatTabsFile,
  type CoworkWorkEntryData,
} from '@canopy/desktop-shared/types';
import { hasMigrationRun, markMigrationRun } from './migrations';
import {
  reportStartupStepFailure,
  type StartupMigrationStepName,
} from './startup-step';
import { readWorkspaceIndexEntries } from './sidebar-items';
import { readChatTabsFileForIndex } from './chat-tabs-reader';
import {
  appendWorkEntryRows,
  readWorkEntriesFileStrict,
  readWorkEntryChatCatalog,
  removeInsertedWorkEntryRow,
} from './cowork-work-entries';
import { getWorkspaceChatTabsFilePath } from './paths';
import { relocateChatPluginDir } from './daemon-chat-plugin-route';
import { isMissingFileError } from './fs-utils';
import {
  COWORK_WORK_ENTRIES_MIGRATION_KEY,
  awaitedCoworkTabs,
  hasV2ChatStorage,
  lateCoworkTabsToSplit,
} from './cowork-late-tabs';
import { validateId } from './validation';
import { sendToAllWindows } from './window-send';
import type { FlatSplitRoute } from '../canopy-runtime/daemon-chat-scope-flat-split-route';

export { COWORK_WORK_ENTRIES_MIGRATION_KEY };

function migratedLegacySlotEntryId(
  workspaceId: string,
  legacySlotId: string,
): string {
  const workspaceHash = createHash('sha256')
    .update(`${workspaceId}\n${legacySlotId}`)
    .digest('hex')
    .slice(0, 24);
  return `migrated-${legacySlotId}-${workspaceHash}`;
}

export function homeChatWorkEntryId(
  workspaceId: string,
  chatId: string,
): string {
  return chatId === COWORK_HOME_WORKTREE_ID
    ? migratedLegacySlotEntryId(workspaceId, COWORK_HOME_WORKTREE_ID)
    : chatId;
}

async function moveEntryChatPlugins(
  workspaceId: string,
  chatId: string,
  entryId: string,
  legacySlotId: string,
  entryChatId = chatId,
): Promise<void> {
  await relocateChatPluginDir(
    [workspaceId, legacySlotId, chatId],
    [workspaceId, entryId, entryChatId],
    'renameIfAbsent',
  );
}

const CLOSED_TERMINALS: ReadonlySet<string> = new Set([
  'uninitialized',
  'exited',
  'error',
]);

async function unlistWithdrawnEntries(
  workspaceId: string,
  entryIds: readonly string[],
): Promise<void> {
  if (entryIds.length === 0) return;
  const { entries } = await readWorkEntriesFileStrict(workspaceId);
  for (const row of entries)
    if (entryIds.includes(row.id))
      await removeInsertedWorkEntryRow(workspaceId, row);
  sendToAllWindows(IPC_CHANNELS.standaloneChatMetaUpdated, {
    projectId: workspaceId,
  });
}

function mayRunTurn(
  projectId: string,
  worktreeId: string,
  chatId: string,
): boolean {
  try {
    return hasLiveChatProviderSession(projectId, worktreeId, chatId);
  } catch (error) {
    if (!(error instanceof AgentSessionRuntimeNotConfiguredError)) throw error;
    return anyChatTurnLivenessProbe(projectId, worktreeId, chatId);
  }
}

async function chatsInUse(
  workspaceId: string,
  legacySlotId: string,
): Promise<string[]> {
  const { liveChatIds } = await readWorkEntryChatCatalog(
    workspaceId,
    legacySlotId,
  );
  if (liveChatIds.length === 0) return [];
  const { claudeTerminalTurnStates } = await import('./terminal-driven-chat');
  const turnState = await claudeTerminalTurnStates();
  return liveChatIds.filter((chatId) => {
    const state = turnState({
      projectId: workspaceId,
      worktreeId: legacySlotId,
      chatId,
    });
    return (
      (state !== undefined && !CLOSED_TERMINALS.has(state)) ||
      chatCloseBlockReason(workspaceId, legacySlotId, chatId) !== null ||
      mayRunTurn(workspaceId, legacySlotId, chatId)
    );
  });
}

async function mayHoldFlatChats(
  workspaceId: string,
  legacySlotId: string,
): Promise<boolean> {
  try {
    await lstat(getWorkspaceChatTabsFilePath(workspaceId, legacySlotId));
    return true;
  } catch (error) {
    if (!isMissingFileError(error)) throw error;
  }
  return hasV2ChatStorage(workspaceId, legacySlotId);
}

export async function splitFlatChatTabsIntoEntries(
  workspaceId: string,
  legacySlotId: string,
  options?: {
    removeLegacySource?: typeof rm;
  },
): Promise<void> {
  if (!(await mayHoldFlatChats(workspaceId, legacySlotId))) return;

  const homeTabsPath = getWorkspaceChatTabsFilePath(workspaceId, legacySlotId);
  const homeTabs = await readChatTabsFileForIndex(workspaceId, legacySlotId);
  const rows: CoworkWorkEntryData[] = [];

  for (const tab of homeTabs.tabs) {
    if (tab.kind === 'file') continue;
    const entryId =
      tab.id === legacySlotId
        ? migratedLegacySlotEntryId(workspaceId, legacySlotId)
        : tab.id;
    validateId(entryId, 'legacy chat id');
    const { getChatStateService } =
      await import('../services/chat-state-service');
    const file: ChatTabsFile = { version: 1, tabs: [tab], activeTabId: tab.id };
    await getChatStateService().copyStorageChats(
      { projectId: workspaceId, worktreeId: legacySlotId },
      { projectId: workspaceId, worktreeId: entryId },
      file,
    );
    rows.push({ id: entryId, createdAt: tab.createdAt });
    await moveEntryChatPlugins(workspaceId, tab.id, entryId, legacySlotId);
  }

  await appendWorkEntryRows(workspaceId, rows);
  await (options?.removeLegacySource ?? rm)(homeTabsPath, { force: true });
  const { getChatStateService } =
    await import('../services/chat-state-service');
  await getChatStateService().replaceCompatibilityTabs(
    { projectId: workspaceId, worktreeId: legacySlotId },
    { ...homeTabs, tabs: [], activeTabId: '' },
    { changedTabIds: [], removedTabIds: homeTabs.tabs.map((tab) => tab.id) },
  );
}

async function splitFlatChatsOnDaemon(
  route: FlatSplitRoute,
  { workspaceId, legacySlotId }: FlatChatSlot,
): Promise<boolean> {
  if (!(await mayHoldFlatChats(workspaceId, legacySlotId))) return true;
  const registered = new Set(
    (await readWorkEntriesFileStrict(workspaceId)).entries.map(({ id }) => id),
  );
  const inUse = await chatsInUse(workspaceId, legacySlotId);
  const { entries, failedChatIds } = await route.copy(workspaceId, inUse);
  const unregistered = entries.filter(
    ({ entryId }) => !registered.has(entryId),
  );
  if (unregistered.length > 0) {
    await appendWorkEntryRows(
      workspaceId,
      unregistered.map(({ entryId, createdAt }) => ({
        id: entryId,
        createdAt,
      })),
    );
    sendToAllWindows(IPC_CHANNELS.standaloneChatMetaUpdated, {
      projectId: workspaceId,
    });
  }
  for (const { chatId, entryId, entryChatId } of entries)
    await moveEntryChatPlugins(
      workspaceId,
      chatId,
      entryId,
      legacySlotId,
      entryChatId,
    );
  const retired = await route.retire(workspaceId, [
    ...new Set([...inUse, ...(await chatsInUse(workspaceId, legacySlotId))]),
  ]);
  await unlistWithdrawnEntries(workspaceId, retired.withdrawnEntryIds);
  const failed = new Set([...failedChatIds, ...retired.failedChatIds]);
  if (failed.size > 0)
    throw new Error(`Flat chats that could not be split: ${failed.size}`);
  return retired.keptChatIds.length === 0;
}

interface FlatChatSlot {
  readonly workspaceId: string;
  readonly legacySlotId: string;
}

interface DaemonFlatChatSplit {
  readonly migrationKeys: readonly string[];
  readonly step: StartupMigrationStepName;
  readonly slots: () => Promise<readonly FlatChatSlot[]>;
}

async function runDaemonFlatChatSplit(
  split: DaemonFlatChatSplit,
): Promise<boolean> {
  const [{ createFlatSplitRoute }, { daemonSession, resolveChatScopeRoute }] =
    await Promise.all([
      import('../canopy-runtime/daemon-chat-scope-flat-split-route'),
      import('../canopy-runtime/daemon-chat-scope-route'),
    ]);
  const route = createFlatSplitRoute({
    route: resolveChatScopeRoute(),
    session: daemonSession,
  });
  if (!route.isDaemon()) return true;
  const failures: unknown[] = [];
  let done = true;
  for (const slot of await split.slots()) {
    try {
      if (!(await splitFlatChatsOnDaemon(route, slot))) done = false;
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw failures[0];
  if (done) for (const key of split.migrationKeys) await markMigrationRun(key);
  return done;
}

const daemonSplitRetryDelaysMs = [5_000, 30_000, 120_000];
let daemonSplits: Promise<unknown> = Promise.resolve();

export function startDaemonFlatChatSplit(split: DaemonFlatChatSplit): void {
  const run = async (): Promise<void> => {
    let failures = 0;
    let waits = 0;
    for (;;) {
      let delayMs: number | undefined;
      try {
        if (await runDaemonFlatChatSplit(split)) return;
        failures = 0;
        const last = daemonSplitRetryDelaysMs.length - 1;
        delayMs = daemonSplitRetryDelaysMs[Math.min(waits, last)];
        waits += 1;
        if (delayMs === undefined) return;
      } catch (error) {
        delayMs = daemonSplitRetryDelaysMs[failures];
        failures += 1;
        if (delayMs === undefined) {
          // eslint-disable-next-line no-console
          console.error('Failed to split flat chats into work entries:', error);
          reportStartupStepFailure(split.step, error);
          return;
        }
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, delayMs).unref();
      });
    }
  };
  daemonSplits = Promise.all([daemonSplits, run()]);
}

export const flatChatSplitTestExports = {
  retryDelaysMs: daemonSplitRetryDelaysMs,
  settled: async (): Promise<void> => {
    await daemonSplits;
  },
};

async function readCoworkWorkspaceIds(): Promise<string[]> {
  return (await readWorkspaceIndexEntries())
    .filter((entry) => entry.type === 'cowork')
    .map((entry) => entry.id);
}

export async function migrateCoworkChatsToWorkEntries(): Promise<void> {
  const awaited = awaitedCoworkTabs();
  const marked = await hasMigrationRun(COWORK_WORK_ENTRIES_MIGRATION_KEY);
  if (marked) {
    for (const { workspaceId, migrationKey } of await lateCoworkTabsToSplit())
      if (!awaited.workspaceIds.has(workspaceId))
        splitCoworkHomes(() => Promise.resolve([workspaceId]), [migrationKey]);
    return;
  }
  splitCoworkHomes(
    async () =>
      (await readCoworkWorkspaceIds()).filter(
        (id) => !awaited.workspaceIds.has(id),
      ),
    awaited.complete && awaited.workspaceIds.size === 0
      ? [COWORK_WORK_ENTRIES_MIGRATION_KEY]
      : [],
  );
}

function splitCoworkHomes(
  readWorkspaceIds: () => Promise<readonly string[]>,
  migrationKeys: readonly string[],
): void {
  startDaemonFlatChatSplit({
    migrationKeys,
    step: 'migration.cowork_work_entries',
    slots: async () =>
      (await readWorkspaceIds()).map((workspaceId) => ({
        workspaceId,
        legacySlotId: COWORK_HOME_WORKTREE_ID,
      })),
  });
}

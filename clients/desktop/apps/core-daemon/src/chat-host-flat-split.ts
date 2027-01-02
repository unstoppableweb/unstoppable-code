import { createHash, randomUUID } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { CanopyOperationError } from '@canopy/core-runtime';
import { stripPendingBind } from '@canopy/core-runtime/node/chat/state/lib/remote-turn-pending-bind';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import { parseWorkEntryRegistry } from '@canopy/core-runtime/node/work-entries/codec';
import {
  CORE_CHAT_SCOPE_MAX_ENTRIES,
  type CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS,
  type CanopySchemaOutput,
} from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  COWORK_HOME_WORKTREE_ID,
} from '@canopy/protocol/chat-targets';
import { stableStringify } from '@canopy/protocol/plans';
import {
  readChatTurnLaunchAttemptLedger,
  type ChatTurnLaunchAttemptRecord,
  type PersistedChatTab,
} from './chat-host-ports';
import { assertNoSymlinkChain } from './chat-host-reads';
import { getExecutionHarnessForModel } from './chat-repository-port';
import { createDaemonWorkspacePortS3Members } from './chat-workspace-port';

type FlatSplitDefinition =
  (typeof CORE_CHAT_SCOPE_INSTRUCTION_DEFINITIONS)['core.chat.scope.flatSplit'];
export type FlatSplitParams = CanopySchemaOutput<FlatSplitDefinition['params']>;
export type FlatSplitResult = CanopySchemaOutput<FlatSplitDefinition['result']>;

type ScopeKey = { readonly projectId: string; readonly worktreeId: string };
type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type ChatMessage = PersistedChatTab['messages'][number];

export interface FlatSplitHost {
  readonly dataRoot: string;
  readonly repository: ChatStateV2Repository;
  readonly confine: (scope: ScopeKey) => Promise<void>;
  readonly admit: <T>(
    scopes: readonly ScopeKey[],
    run: () => Promise<T>,
  ) => Promise<T>;
  readonly isRetiring: (scope: ScopeKey) => Promise<boolean>;
  readonly onChatFailure: (error: unknown) => void;
}

export function flatChatEntryId(
  projectId: string,
  slotId: string,
  chatId: string,
): string {
  if (chatId !== slotId) return chatId;
  const hash = createHash('sha256')
    .update(`${projectId}\n${slotId}`)
    .digest('hex')
    .slice(0, 24);
  return `migrated-${slotId}-${hash}`;
}

function flatSlot(dataRoot: string, projectId: string): ScopeKey {
  if (projectId === APP_ADVISOR_PROJECT_ID)
    return { projectId, worktreeId: APP_ADVISOR_WORKTREE_ID };
  if (
    createDaemonWorkspacePortS3Members({
      dataRoot,
    }).chatScopeWithoutWorktreeRows(projectId, COWORK_HOME_WORKTREE_ID) !==
    'cowork'
  )
    throw new CanopyOperationError({
      kind: 'permission_denied',
      message: 'This project keeps no flat chats.',
      retry: { kind: 'never' },
    });
  return { projectId, worktreeId: COWORK_HOME_WORKTREE_ID };
}

function readIndex(
  repository: ChatStateV2Repository,
  scope: ScopeKey,
): Promise<ChatState> {
  return repository.getState(
    scope,
    { chatIds: [] },
    { initializeIfMissing: false },
  );
}

const wholeChat = (
  chatId: string,
): { chatIds: string[]; fullTranscript: true; rawStreamCards: true } => ({
  chatIds: [chatId],
  fullTranscript: true,
  rawStreamCards: true,
});

function digest(value: unknown): string {
  return createHash('sha256')
    .update(stableStringify(value) ?? 'null')
    .digest('hex')
    .slice(0, 32);
}

const UPKEEP_FIELDS: ReadonlySet<string> = new Set<keyof PersistedChatTab>([
  'transcript',
  'transcriptLoaded',
  'transcriptWindow',
  'unread',
  'unreadMarkedManually',
  'markerRevision',
  'attentionDismissedAt',
  'discovery',
  'usage',
  'agentUsage',
  'claudeTerminal',
  'claudeConnectorAvailability',
  'inheritedPluginDefaultsVersion',
]);

interface ChatKeys {
  readonly chat: string;
  readonly cards: string;
}

function chatKeys(tab: PersistedChatTab): ChatKeys {
  const { messages, ...metadata } = tab;
  const cardIds = new Set(
    messages.flatMap(({ blocks }) =>
      blocks.flatMap((block) =>
        block.type === 'delegated_agent_call' ? [block.agentBlockId] : [],
      ),
    ),
  );
  const rows: unknown[] = [];
  const cards: unknown[] = [];
  for (const message of messages) {
    const own = message.blocks.filter(
      ({ type }) => type !== 'delegated_agent_call',
    );
    const isCard =
      own.length < message.blocks.length ||
      (message.parentBlockId !== undefined &&
        cardIds.has(message.parentBlockId));
    if (isCard) cards.push(message);
    if (!isCard) rows.push(message);
    else if (own.length > 0 && message.parentBlockId === undefined)
      rows.push({ ...message, blocks: own });
  }
  return {
    chat: digest([
      Object.entries(metadata).filter(([field]) => !UPKEEP_FIELDS.has(field)),
      rows,
    ]),
    cards: digest(cards),
  };
}

interface FlatCopy extends ChatKeys {
  readonly entryId: string;
  readonly entryKey: string;
  readonly copyId: string;
}

const COPIED = 'flat-split:copied:';
const RETIRED = 'flat-split:retired:';
const TAKEN = 'flat-split:taken:';

function recordId(prefix: string, fields: readonly string[]): string {
  return `${prefix}${JSON.stringify([...fields, randomUUID()])}`;
}

function recordFields(id: string, prefix: string): string[] | undefined {
  if (!id.startsWith(prefix)) return undefined;
  const fields: unknown = JSON.parse(id.slice(prefix.length));
  return Array.isArray(fields) &&
    fields.every((field): field is string => typeof field === 'string')
    ? fields
    : undefined;
}

type CopyLog = ReadonlyMap<string, ReadonlyMap<string, FlatCopy>>;

async function readCopyLog(
  repository: ChatStateV2Repository,
  slot: ScopeKey,
): Promise<CopyLog> {
  const log = new Map<string, Map<string, FlatCopy>>();
  for (const id of await repository.recordedMutationIds(slot)) {
    const retired = recordFields(id, RETIRED);
    if (retired) log.delete(retired[0]);
    const copied = recordFields(id, COPIED);
    if (copied?.length !== 7) continue;
    const [chatId, entryId, chat, cards, entryKey, copyId] = copied;
    const copies = log.get(chatId) ?? new Map<string, FlatCopy>();
    copies.set(entryId, { entryId, chat, cards, entryKey, copyId });
    log.set(chatId, copies);
  }
  return log;
}

async function recordCopy(
  repository: ChatStateV2Repository,
  slot: ScopeKey,
  chatId: string,
  copy: FlatCopy,
): Promise<boolean> {
  const { applied } = await repository.transactWith(
    slot,
    ({ tabsFile }) =>
      tabsFile.tabs.some(({ id }) => id === chatId)
        ? [{ type: 'tab.metadata_patched', tabId: chatId, patch: {} }]
        : [],
    {
      source: 'migration',
      mutationId: recordId(COPIED, [
        chatId,
        copy.entryId,
        copy.chat,
        copy.cards,
        copy.entryKey,
        copy.copyId,
      ]),
      chatIds: [chatId],
    },
  );
  return applied;
}

const ACTIVE_RUNTIMES: ReadonlySet<string> = new Set([
  'queued',
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);
const LIVE_ATTEMPTS: ReadonlySet<string> = new Set([
  'admitted',
  'claimed',
  'accepted',
]);

function isInUse(
  state: Pick<ChatState, 'runtimeByChatId'>,
  attempts: readonly ChatTurnLaunchAttemptRecord[],
  tab: PersistedChatTab,
): boolean {
  const runtime = state.runtimeByChatId[tab.id];
  return (
    (runtime !== undefined &&
      (ACTIVE_RUNTIMES.has(runtime.status) ||
        runtime.queuedMessageIds.length > 0 ||
        (runtime.queuedMessages?.length ?? 0) > 0)) ||
    attempts.some(
      (attempt) =>
        attempt.chatId === tab.id && LIVE_ATTEMPTS.has(attempt.state),
    )
  );
}

async function readAttempts(
  repository: ChatStateV2Repository,
  scope: ScopeKey,
): Promise<readonly ChatTurnLaunchAttemptRecord[]> {
  const stored = await repository.getTurnLaunchAttempts(scope);
  if (stored === undefined) return [];
  const ledger = readChatTurnLaunchAttemptLedger(stored);
  if (!ledger) throw new Error('The chat turn launch attempts are unreadable');
  return ledger.records;
}

async function readChat(
  repository: ChatStateV2Repository,
  scope: ScopeKey,
  chatId: string,
): Promise<{ state: ChatState; tab: PersistedChatTab | undefined }> {
  const state = await repository.getState(scope, wholeChat(chatId));
  return { state, tab: state.tabsFile.tabs.find(({ id }) => id === chatId) };
}

class FlatChatBusyError extends Error {}

function copyTarget(
  slot: ScopeKey,
  chatId: string,
  turn: number,
): { entry: ScopeKey; chatId: string } {
  const { projectId, worktreeId: slotId } = slot;
  if (turn === 0)
    return {
      entry: {
        projectId,
        worktreeId: flatChatEntryId(projectId, slotId, chatId),
      },
      chatId,
    };
  const id = `kept-${digest([projectId, slotId, chatId, turn]).slice(0, 24)}`;
  return { entry: { projectId, worktreeId: id }, chatId: id };
}

type EntryState =
  | { readonly kind: 'free' | 'taken' | 'removed' }
  | { readonly kind: 'held'; readonly tab?: PersistedChatTab };

const lastTaken = (ids: readonly string[]): number =>
  ids.reduce((last, id, index) => (id.startsWith(TAKEN) ? index : last), -1);

async function entryState(
  host: FlatSplitHost,
  entry: ScopeKey,
  chatId: string,
  copy: FlatCopy | undefined,
): Promise<EntryState> {
  const { repository } = host;
  if (await host.isRetiring(entry)) return { kind: 'removed' };
  const { tabsFile, archivesFile } = await readIndex(repository, entry);
  if (tabsFile.tabs.some(({ id, kind }) => id === chatId && kind !== 'file'))
    return {
      kind: 'held',
      tab: (await readChat(repository, entry, chatId)).tab,
    };
  if (archivesFile.archived.some(({ tab }) => tab.id === chatId))
    return { kind: 'held' };
  if (!tabsFile.revision || !(await repository.hasRemovedTab(entry, chatId)))
    return { kind: 'free' };
  const ids = await repository.recordedMutationIds(entry);
  const taken = lastTaken(ids);
  return {
    kind:
      taken > (copy ? ids.lastIndexOf(copy.copyId) : -1) ? 'taken' : 'removed',
  };
}

type RegistryRow = ReturnType<typeof parseWorkEntryRegistry>['entries'][number];

async function registeredEntries(
  dataRoot: string,
  projectId: string,
): Promise<ReadonlyMap<string, RegistryRow>> {
  const registry = [
    projectId === APP_ADVISOR_PROJECT_ID ? 'app-workspaces' : 'workspaces',
    projectId,
    'work-entries.json',
  ];
  const root = await realpath(dataRoot);
  if (!(await assertNoSymlinkChain(dataRoot, registry, 'file', root)))
    return new Map();
  const { entries } = parseWorkEntryRegistry(
    await readFile(join(dataRoot, ...registry), 'utf8'),
  );
  return new Map(entries.map((row) => [row.id, row]));
}

function isUntouched(
  held: PersistedChatTab | undefined,
  copy: FlatCopy | undefined,
): boolean {
  return held !== undefined && copy?.entryKey === chatKeys(held).chat;
}

async function takeCopy(
  repository: ChatStateV2Repository,
  entry: ScopeKey,
  chatId: string,
  key: string,
): Promise<boolean> {
  const { applied } = await repository.transactWith(
    entry,
    (current, _revision, { turnLaunchAttempts }) => {
      const tab = current.tabsFile.tabs.find(({ id }) => id === chatId);
      return !tab ||
        isInUse(current, turnLaunchAttempts?.toLedger().records ?? [], tab) ||
        chatKeys(tab).chat !== key
        ? []
        : [{ type: 'tab.removed', tabId: chatId }];
    },
    {
      source: 'migration',
      mutationId: `${TAKEN}${randomUUID()}`,
      ...wholeChat(chatId),
    },
  );
  return applied;
}

function runsOnClaude(tab: PersistedChatTab): boolean {
  if (!['claude', 'ollama'].includes(tab.providerType ?? 'claude'))
    return false;
  const harness =
    tab.executionHarness ??
    (tab.model ? getExecutionHarnessForModel(tab.model) : undefined);
  return harness === undefined || harness === 'claude';
}

function withoutSharedSession(
  tab: PersistedChatTab,
  slot: ScopeKey,
): PersistedChatTab {
  const own = { ...tab };
  delete own.providerSessions;
  delete own.guessedSdkSessionId;
  delete own.claudeTerminal;
  delete own.sharedRun;
  if (!runsOnClaude(tab)) {
    delete own.sdkSessionId;
    delete own.claudeForkSessionOnNextSend;
  } else if (tab.sdkSessionId !== undefined) {
    const atMessageId = lastMessageId(tab);
    own.claudeForkSessionOnNextSend = true;
    own.forkedFrom = {
      ...copyTarget(slot, tab.id, 0).entry,
      chatId: tab.id,
      ...(atMessageId !== undefined && { atMessageId }),
      resumePointRequired: true,
    };
  }
  return own;
}

function lastMessageId(tab: PersistedChatTab): string | undefined {
  return tab.messages[tab.messages.length - 1]?.id;
}

async function copyChat(
  repository: ChatStateV2Repository,
  slot: ScopeKey,
  target: ReturnType<typeof copyTarget>,
  state: ChatState,
  tab: PersistedChatTab,
): Promise<boolean> {
  const { role: _role, ...roleFree } = tab;
  void _role;
  const renamed = target.chatId !== tab.id;
  const requestKey = `flat-split:${randomUUID()}`;
  const sourceChatIds =
    renamed ||
    Object.values(state.runtimeByChatId).some(
      ({ status, queuedMessageIds }) =>
        ACTIVE_RUNTIMES.has(status) || queuedMessageIds.length > 0,
    )
      ? { [target.chatId]: tab.id }
      : undefined;
  const lastRead = renamed ? lastMessageId(tab) : undefined;
  const throughMessageIds =
    lastRead === undefined ? undefined : { [target.chatId]: lastRead };
  const pendingQuestions = (state.tabsFile.pendingQuestions ?? [])
    .filter(({ chatId }) => chatId === tab.id)
    .map((question) => ({ ...question, chatId: target.chatId }));
  await repository.copyChats(
    slot,
    target.entry,
    {
      tabsFile: {
        version: 1,
        tabs: [
          {
            ...stripPendingBind(
              renamed ? withoutSharedSession(roleFree, slot) : roleFree,
            ),
            id: target.chatId,
            messages: [],
          },
        ],
        activeTabId: target.chatId,
        ...(pendingQuestions.length > 0 && { pendingQuestions }),
      },
      archivesFile: { version: 1, archived: [] },
    },
    sourceChatIds,
    undefined,
    throughMessageIds,
    undefined,
    undefined,
    'move',
    { refuseExistingIds: true, requestKey, format4Destination: 'any' },
  );
  const copyId = repository.copyRequestMutationId(
    slot,
    target.entry,
    [target.chatId],
    requestKey,
    sourceChatIds,
    throughMessageIds,
  );
  const copied = (await readChat(repository, target.entry, target.chatId)).tab;
  const ids = await repository.recordedMutationIds(target.entry);
  const recorded = await recordCopy(repository, slot, tab.id, {
    entryId: target.entry.worktreeId,
    ...chatKeys(tab),
    entryKey:
      copied && ids[ids.length - 1] === copyId ? chatKeys(copied).chat : '',
    copyId,
  });
  if (!recorded && copied)
    await takeCopy(
      repository,
      target.entry,
      target.chatId,
      chatKeys(copied).chat,
    );
  return recorded;
}

const MAX_COPIES = 64;

async function ensureCopied(
  host: FlatSplitHost,
  slot: ScopeKey,
  chatId: string,
  copies: ReadonlyMap<string, FlatCopy> | undefined,
  registered: ReadonlyMap<string, RegistryRow>,
): Promise<ReturnType<typeof copyTarget> | undefined> {
  const { repository } = host;
  const { state, tab } = await readChat(repository, slot, chatId);
  if (!tab || isInUse(state, await readAttempts(repository, slot), tab))
    throw new FlatChatBusyError('The flat chat is in use');
  const keys = chatKeys(tab);
  for (let turn = 0; turn < MAX_COPIES; turn += 1) {
    const target = copyTarget(slot, chatId, turn);
    const { entry } = target;
    if (!isValidId(entry.worktreeId)) throw new Error('Invalid legacy chat id');
    await host.confine(entry);
    const copy = copies?.get(entry.worktreeId);
    if (await host.isRetiring(entry)) {
      if (copy?.chat === keys.chat) return undefined;
      continue;
    }
    const placed = await host.admit([slot, entry], async () => {
      const held = await entryState(host, entry, target.chatId, copy);
      if (held.kind === 'removed')
        return copy?.chat === keys.chat ? 'gone' : 'further';
      if (held.kind === 'held') {
        const listed = registered.has(entry.worktreeId);
        const untouched = isUntouched(held.tab, copy);
        if (
          copy?.chat === keys.chat &&
          (copy.cards === keys.cards || !untouched)
        )
          return 'here';
        if (
          !untouched &&
          (!copy || !listed) &&
          held.tab &&
          holdsRows(held.tab, tab)
        ) {
          const heldKeys = chatKeys(held.tab);
          await recordCopy(repository, slot, chatId, {
            entryId: entry.worktreeId,
            ...keys,
            entryKey:
              heldKeys.chat === keys.chat && heldKeys.cards === keys.cards
                ? keys.chat
                : '',
            copyId: '',
          });
          return 'here';
        }
        if (!copy || !untouched) return 'further';
        if (!(await takeCopy(repository, entry, target.chatId, copy.entryKey)))
          throw new FlatChatBusyError('The entry is in use');
      }
      return (await copyChat(repository, slot, target, state, tab))
        ? 'here'
        : 'gone';
    });
    if (placed === 'here') return target;
    if (placed === 'gone') return undefined;
  }
  throw new Error('A flat chat has too many entries');
}

function holdsRows(holder: PersistedChatTab, chat: PersistedChatTab): boolean {
  const content = ({ blocks, blocksRef }: ChatMessage): string =>
    digest([blocks, blocksRef]);
  const held = new Map(
    holder.messages.map((message) => [message.id, content(message)]),
  );
  return chat.messages.every(
    (message) => held.get(message.id) === content(message),
  );
}

async function copyFlatChats(
  host: FlatSplitHost,
  slot: ScopeKey,
  inUse: ReadonlySet<string>,
): Promise<FlatSplitResult> {
  const { repository } = host;
  const state = await readIndex(repository, slot);
  if (state.tabsFile.tabs.length > CORE_CHAT_SCOPE_MAX_ENTRIES)
    throw new CanopyOperationError({
      kind: 'resource_exhausted',
      code: 'core.chat.scope.tooLarge',
      message: 'The chat scope holds too many chats for one operation.',
      retry: { kind: 'never' },
    });
  const entries: Extract<FlatSplitResult, { outcome: 'copied' }>['entries'] =
    [];
  const failedChatIds: string[] = [];
  const chats = state.tabsFile.tabs.filter(({ kind }) => kind !== 'file');
  if (chats.length === 0) return { outcome: 'copied', entries, failedChatIds };
  const log = await readCopyLog(repository, slot);
  const registered = await registeredEntries(host.dataRoot, slot.projectId);
  for (const { id: chatId, createdAt } of chats) {
    if (inUse.has(chatId)) continue;
    try {
      const target = await ensureCopied(
        host,
        slot,
        chatId,
        log.get(chatId),
        registered,
      );
      if (target)
        entries.push({
          chatId,
          entryId: target.entry.worktreeId,
          entryChatId: target.chatId,
          createdAt:
            createdAt.length > 0 && createdAt.length <= 256
              ? createdAt
              : new Date().toISOString(),
        });
    } catch (error) {
      if (error instanceof FlatChatBusyError) continue;
      host.onChatFailure(error);
      failedChatIds.push(chatId);
    }
  }
  return { outcome: 'copied', entries, failedChatIds };
}

function recordedTarget(
  slot: ScopeKey,
  chatId: string,
  entryId: string,
): ReturnType<typeof copyTarget> {
  const first = copyTarget(slot, chatId, 0);
  return first.entry.worktreeId === entryId
    ? first
    : {
        entry: { projectId: slot.projectId, worktreeId: entryId },
        chatId: entryId,
      };
}

async function isSettled(
  host: FlatSplitHost,
  slot: ScopeKey,
  tab: PersistedChatTab,
  copies: ReadonlyMap<string, FlatCopy>,
  registered: ReadonlyMap<string, RegistryRow>,
): Promise<boolean> {
  const keys = chatKeys(tab);
  for (const copy of copies.values()) {
    if (copy.chat !== keys.chat) continue;
    const target = recordedTarget(slot, tab.id, copy.entryId);
    await host.confine(target.entry);
    const held = await entryState(host, target.entry, target.chatId, copy);
    if (held.kind === 'removed') return true;
    if (held.kind !== 'held' || !registered.has(copy.entryId)) continue;
    if (copy.cards === keys.cards || !isUntouched(held.tab, copy)) return true;
  }
  return false;
}

async function retireChat(
  host: FlatSplitHost,
  slot: ScopeKey,
  chatId: string,
  copies: ReadonlyMap<string, FlatCopy>,
  registered: ReadonlyMap<string, RegistryRow>,
): Promise<boolean> {
  const { repository } = host;
  const { tab } = await readChat(repository, slot, chatId);
  if (!tab || !(await isSettled(host, slot, tab, copies, registered)))
    return false;
  return removeUnchangedChat(repository, slot, chatId, chatKeys(tab));
}

async function removeUnchangedChat(
  repository: ChatStateV2Repository,
  slot: ScopeKey,
  chatId: string,
  keys: ChatKeys,
): Promise<boolean> {
  const checked = digest(keys);
  const { applied } = await repository.transactWith(
    slot,
    (current, _revision, { turnLaunchAttempts }) => {
      const { tabs } = current.tabsFile;
      const latest = tabs.find(({ id }) => id === chatId);
      if (
        !latest ||
        isInUse(
          current,
          turnLaunchAttempts?.toLedger().records ?? [],
          latest,
        ) ||
        digest(chatKeys(latest)) !== checked
      )
        return [];
      const others = tabs.filter(({ id }) => id !== chatId);
      return [
        latest,
        ...(others.every(({ kind }) => kind === 'file') ? others : []),
      ].map(({ id }) => ({ type: 'tab.removed' as const, tabId: id }));
    },
    {
      source: 'migration',
      mutationId: recordId(RETIRED, [chatId]),
      ...wholeChat(chatId),
    },
  );
  return applied;
}

interface OldCopy {
  readonly chatId: string;
  readonly keys: ChatKeys;
  readonly held: boolean;
}

async function unchangedOldCopies(
  repository: ChatStateV2Repository,
  slot: ScopeKey,
  task: ScopeKey,
): Promise<OldCopy[]> {
  const { tabsFile } = await readIndex(repository, slot);
  if (tabsFile.tabs.every(({ kind }) => kind === 'file')) return [];
  const log = await readCopyLog(repository, slot);
  const unchanged: OldCopy[] = [];
  for (const { id: chatId } of tabsFile.tabs) {
    const copy = log.get(chatId)?.get(task.worktreeId);
    if (!copy) continue;
    const { tab } = await readChat(repository, slot, chatId);
    if (!tab) continue;
    const keys = chatKeys(tab);
    if (keys.chat !== copy.chat) continue;
    const target = recordedTarget(slot, chatId, copy.entryId);
    const held =
      (await everHeld(repository, task, target.chatId)) &&
      (await keptCopy(repository, task, target.chatId, copy, tab));
    if (held && keys.cards !== copy.cards) continue;
    unchanged.push({ chatId, keys, held });
  }
  return unchanged;
}

async function keptCopy(
  repository: ChatStateV2Repository,
  entry: ScopeKey,
  chatId: string,
  copy: FlatCopy,
  old: PersistedChatTab,
): Promise<boolean> {
  const ids = await repository.recordedMutationIds(entry);
  const taken = lastTaken(ids);
  if (copy.copyId !== '') return ids.lastIndexOf(copy.copyId) > taken;
  const { tab } = await readChat(repository, entry, chatId);
  return taken < 0 && tab !== undefined && holdsRows(tab, old);
}

async function forgetCopies(
  repository: ChatStateV2Repository,
  slot: ScopeKey,
  chatId: string,
): Promise<void> {
  await repository.transactWith(
    slot,
    ({ tabsFile }) =>
      tabsFile.tabs.some(({ id }) => id === chatId)
        ? [{ type: 'tab.metadata_patched', tabId: chatId, patch: {} }]
        : [],
    {
      source: 'migration',
      mutationId: recordId(RETIRED, [chatId]),
      chatIds: [chatId],
    },
  );
}

async function everHeld(
  repository: ChatStateV2Repository,
  entry: ScopeKey,
  chatId: string,
): Promise<boolean> {
  const { tabsFile, archivesFile } = await readIndex(repository, entry);
  return (
    tabsFile.tabs.some(({ id }) => id === chatId) ||
    archivesFile.archived.some(({ tab }) => tab.id === chatId) ||
    (tabsFile.revision !== undefined &&
      (await repository.hasRemovedTab(entry, chatId)))
  );
}

export async function removeOldBotCopy(
  host: Pick<FlatSplitHost, 'repository' | 'admit' | 'onChatFailure'>,
  task: ScopeKey,
): Promise<void> {
  if (
    task.projectId !== APP_ADVISOR_PROJECT_ID ||
    task.worktreeId === APP_ADVISOR_WORKTREE_ID
  )
    return;
  const slot = {
    projectId: task.projectId,
    worktreeId: APP_ADVISOR_WORKTREE_ID,
  };
  let unchanged: OldCopy[];
  try {
    unchanged = await unchangedOldCopies(host.repository, slot, task);
  } catch (error) {
    host.onChatFailure(error);
    return;
  }
  for (const { chatId, keys, held } of unchanged)
    await host.admit([slot], async () => {
      if (held) await removeUnchangedChat(host.repository, slot, chatId, keys);
      else await forgetCopies(host.repository, slot, chatId);
    });
}

function hasUserMarks(row: RegistryRow): boolean {
  return (
    row.hasUserChanges === true ||
    row.title !== undefined ||
    row.pinned === true ||
    row.status === 'done'
  );
}

async function withdrawCopies(
  host: FlatSplitHost,
  slot: ScopeKey,
  chatId: string,
  copies: ReadonlyMap<string, FlatCopy>,
  registered: ReadonlyMap<string, RegistryRow>,
): Promise<string[]> {
  const { repository } = host;
  const withdrawn: string[] = [];
  for (const copy of copies.values()) {
    const target = recordedTarget(slot, chatId, copy.entryId);
    const { entry } = target;
    await host.confine(entry);
    const row = registered.get(copy.entryId);
    if ((await host.isRetiring(entry)) || (row && hasUserMarks(row))) continue;
    const empty = await host.admit([entry], async () => {
      const held = await entryState(host, entry, target.chatId, copy);
      if (
        held.kind !== 'taken' &&
        !(
          held.kind === 'held' &&
          (await takeCopy(repository, entry, target.chatId, copy.entryKey))
        )
      )
        return false;
      const { tabsFile, archivesFile } = await readIndex(repository, entry);
      return tabsFile.tabs.length + archivesFile.archived.length === 0;
    });
    if (row && empty) withdrawn.push(copy.entryId);
  }
  return withdrawn;
}

async function retireFlatChats(
  host: FlatSplitHost,
  slot: ScopeKey,
  inUse: ReadonlySet<string>,
): Promise<FlatSplitResult> {
  const { repository } = host;
  const result: Extract<FlatSplitResult, { outcome: 'retired' }> = {
    outcome: 'retired',
    retiredChatIds: [],
    keptChatIds: [],
    failedChatIds: [],
    withdrawnEntryIds: [],
  };
  const { tabsFile } = await readIndex(repository, slot);
  if (!tabsFile.revision) return result;
  const log = await readCopyLog(repository, slot);
  const registered = await registeredEntries(host.dataRoot, slot.projectId);
  const live = new Set(
    tabsFile.tabs.flatMap(({ id, kind }) => (kind === 'file' ? [] : [id])),
  );
  for (const chatId of new Set([...live, ...log.keys()])) {
    const copies = log.get(chatId) ?? new Map<string, FlatCopy>();
    try {
      if (!live.has(chatId))
        result.withdrawnEntryIds.push(
          ...(await withdrawCopies(host, slot, chatId, copies, registered)),
        );
      else if (
        !inUse.has(chatId) &&
        (await host.admit([slot], () =>
          retireChat(host, slot, chatId, copies, registered),
        ))
      )
        result.retiredChatIds.push(chatId);
      else result.keptChatIds.push(chatId);
    } catch (error) {
      host.onChatFailure(error);
      result.failedChatIds.push(chatId);
    }
  }
  return result;
}

export async function runFlatChatSplit(
  host: FlatSplitHost,
  params: FlatSplitParams,
): Promise<FlatSplitResult> {
  const slot = flatSlot(host.dataRoot, params.projectId);
  await host.confine(slot);
  const inUse = new Set(params.inUseChatIds);
  return params.step === 'copy'
    ? copyFlatChats(host, slot, inUse)
    : retireFlatChats(host, slot, inUse);
}

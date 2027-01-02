import {
  historyMessages,
  historyScope,
  historyReadFailure,
  historyRecords,
} from '../canopy-runtime/daemon-chat-history-reads';
import type { Dirent } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { isArchivedContainerExpired } from '@canopy/desktop-shared/lib/archive-retention';
import { classifyChatScopeProject } from '@canopy/protocol/chat-targets';
import {
  isArchiveDeletionAside,
  isValidId,
} from '@canopy/core-runtime/node/identifiers';
import { isUserTurnBoundary } from '@canopy/agent-transcript/lib/turn-boundary';
import { isHumanAuthoredUserMessage } from '@canopy/agent-transcript/transcript-storage';
import {
  COWORK_HOME_WORKTREE_ID,
  type PersistedChatMessage,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  readArchivedContainerManifest,
  withArchivedWorkspaceOperationLock,
  readArchivedContainerManifestIncludingExpired,
} from '../lib/archived-containers';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isErrnoException } from '../lib/type-guards';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  getArchivedContainerChatsPath,
  getArchivedContainerChatArchivesPath,
  getArchivedContainerDir,
  getArchivedContainersRootDir,
  getWorkspaceChatArchivesFilePath,
  getWorkspaceChatTabsFilePath,
  getWorkspacesRootDir,
} from '../lib/paths';
import { ChatStorageV2 } from '../lib/chat-storage-v2';
import { readWorkspaceOwnership } from '../lib/workspace-persistence';
import { isOwnerAvailable, memberOrganizationsNow } from './owners';
import { ChatStateV2Backend } from '../services/chat-state-v2-backend';
import {
  FINGERPRINT_RETENTION_MS,
  type ChatChainFingerprint,
  type FingerprintRow,
  type FingerprintStore,
  type RetainedChats,
} from './fingerprint-store';
import {
  appendToolShape,
  leadingSkillInvocation,
  MAX_PROMPT_INPUT_CHARS,
  toolShapeEntry,
} from '@canopy/core-runtime/node/catalog/skill-suggestions/normalize';
import {
  resolveTurnPartition,
  type SkillSuggestionPartition,
} from './partition';
import { buildTurnFingerprint, extendChatChain } from './recording';
import {
  archivedNativeChats,
  listChats,
  liveTerminalChatIds,
  readChatMessages,
  type ChatScope,
  type ListedChat,
} from './chat-reads';
import type { SkillSuggestionStatePort } from './daemon-client';
import type { TimeSlicer } from '@canopy/core-runtime/node/catalog/skill-suggestions/time-slicer';
import { worktreeIdForStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';

export const BACKFILL_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
export const BACKFILL_MAX_CHATS = 300;
export const BACKFILL_MAX_TURNS_PER_CHAT = 200;

export type BackfillArchiveSource =
  | 'worktree-archive'
  | 'cowork-archive'
  | 'archived-container';

export interface BackfillChatRef {
  projectId: string;
  worktreeId: string;
  chatId: string;
  lastActivityAt: number;
  source?: BackfillArchiveSource;
}

export interface ExtractedTurn {
  userMessageId: string;
  text: string;
  timestamp: number;
  tools: string[];
}

export interface ExtractedChat {
  turns: ExtractedTurn[];
  automation: boolean;
  capped?: boolean;
}

function isArchiveSource(value: unknown): value is BackfillArchiveSource {
  return (
    value === 'worktree-archive' ||
    value === 'cowork-archive' ||
    value === 'archived-container'
  );
}

function chatKey(ref: Omit<BackfillChatRef, 'lastActivityAt'>): string {
  const ids = [ref.projectId, ref.worktreeId, ref.chatId];
  return JSON.stringify(ref.source ? [...ids, ref.source] : ids);
}

function parseChatKey(
  key: string,
): Omit<BackfillChatRef, 'lastActivityAt'> | null {
  try {
    const parsed: unknown = JSON.parse(key);
    if (!Array.isArray(parsed) || (parsed.length !== 3 && parsed.length !== 4))
      return null;
    const fields: unknown[] = parsed;
    const projectId = fields[0];
    const worktreeId = fields[1];
    const chatId = fields[2];
    const source = fields[3];
    if (
      typeof projectId === 'string' &&
      typeof worktreeId === 'string' &&
      typeof chatId === 'string' &&
      projectId &&
      worktreeId &&
      chatId
    ) {
      if (source === undefined) return { projectId, worktreeId, chatId };
      if (isArchiveSource(source))
        return { projectId, worktreeId, chatId, source };
    }
  } catch {}
  return null;
}

function isRecordableTab(tab: {
  kind?: string;
  interfaceMode?: string | null;
}): boolean {
  return (
    tab.kind !== 'file' &&
    tab.interfaceMode !== 'claude-code' &&
    tab.interfaceMode !== 'auto'
  );
}

function userText(message: PersistedChatMessage): string {
  const parts: string[] = [];
  let length = 0;
  for (const block of message.blocks) {
    if (block.type !== 'text') continue;
    parts.push(block.text);
    length += block.text.length;
    if (length >= MAX_PROMPT_INPUT_CHARS) break;
  }
  return parts.join('\n').slice(0, MAX_PROMPT_INPUT_CHARS);
}

function skillFromInput(input: string): { skill?: unknown } | undefined {
  if (input.length > 2000) return undefined;
  try {
    const parsed: unknown = JSON.parse(input);
    return parsed !== null && typeof parsed === 'object' && 'skill' in parsed
      ? { skill: parsed.skill }
      : undefined;
  } catch {
    return undefined;
  }
}

export async function extractChatTurns(
  messages: AsyncIterable<PersistedChatMessage>,
  options: { cutoff: number; slicer: TimeSlicer; maxTurns?: number },
): Promise<ExtractedChat | null> {
  const maxTurns = options.maxTurns ?? BACKFILL_MAX_TURNS_PER_CHAT;
  const turns: ExtractedTurn[] = [];
  let current: ExtractedTurn | null = null;
  for await (const message of messages) {
    if (!(await options.slicer.tick())) return null;
    if (message.timestamp < options.cutoff) continue;
    if (message.blocks.some((block) => block.type === 'automation_info')) {
      return { turns: [], automation: true };
    }
    if (message.role === 'user') {
      if (
        message.hidden === true ||
        !isHumanAuthoredUserMessage(message) ||
        !isUserTurnBoundary(message)
      ) {
        continue;
      }
      if (turns.length >= maxTurns)
        return { turns, automation: false, capped: true };
      const text = userText(message);
      const tools: string[] = [];
      const leading = leadingSkillInvocation(text);
      if (leading) appendToolShape(tools, `skill:${leading}`);
      current = {
        userMessageId: message.id,
        text,
        timestamp: message.timestamp,
        tools,
      };
      turns.push(current);
      continue;
    }
    if (!current || message.role !== 'assistant' || message.parentToolUseId) {
      continue;
    }
    for (const block of message.blocks) {
      if (block.type !== 'tool_use') continue;
      const entry = toolShapeEntry(
        block.toolName,
        block.toolName === 'Skill' ? skillFromInput(block.input) : undefined,
      );
      if (entry) appendToolShape(current.tools, entry);
    }
  }
  return { turns, automation: false };
}

export interface BackfillDeps {
  store: FingerprintStore;
  state: SkillSuggestionStatePort;
  slicer: TimeSlicer;
  now: () => number;
  isAllowed: () => boolean;
  listChats: (
    now: number,
    isAllowed: () => boolean,
  ) => Promise<BackfillChatRef[] | null>;
  readTranscript: <T>(
    ref: Omit<BackfillChatRef, 'lastActivityAt'>,
    consume: (messages: AsyncIterable<PersistedChatMessage>) => Promise<T>,
    isAllowed: () => boolean,
  ) => Promise<T>;
  resolvePartition: (
    ref: Omit<BackfillChatRef, 'lastActivityAt'>,
  ) => Promise<SkillSuggestionPartition | null>;
  readAgainLater?: (key: string, error: unknown) => boolean;
}

export type BackfillResult = 'done' | 'cancelled';

export async function runBackfill(deps: BackfillDeps): Promise<BackfillResult> {
  const now = deps.now();
  const epoch = deps.state.epoch();
  const state = await deps.state.readScanState();
  if (state.backfill.done) return 'done';
  let snapshot = state.backfill.chatIdsSnapshot;
  let index = state.backfill.nextChatIndex;
  if (!snapshot) {
    const chats = await deps.listChats(now, deps.isAllowed);
    if (!chats || !deps.isAllowed() || deps.slicer.stopped) return 'cancelled';
    snapshot = chats.map((ref) => chatKey(ref));
    index = 0;
    if (!(await deps.state.backfillStart(epoch, snapshot))) return 'cancelled';
  }
  const cutoff = now - BACKFILL_WINDOW_MS;
  for (; index < snapshot.length; index += 1) {
    if (!deps.isAllowed() || !(await deps.slicer.tick())) return 'cancelled';
    const ref = parseChatKey(snapshot[index] ?? '');
    const rows = ref ? await backfillChat(ref, cutoff, deps) : [];
    if (rows === null) return 'cancelled';
    if (!deps.isAllowed()) return 'cancelled';
    if (rows.length > 0) await deps.store.append(rows);
    if (!deps.isAllowed()) return 'cancelled';
    const advanced = await deps.state.backfillAdvance(
      epoch,
      index + 1,
      snapshot,
    );
    if (!advanced) return 'cancelled';
  }
  if (!deps.isAllowed()) return 'cancelled';
  return (await deps.state.backfillComplete(epoch)) ? 'done' : 'cancelled';
}

async function backfillChat(
  ref: Omit<BackfillChatRef, 'lastActivityAt'>,
  cutoff: number,
  deps: BackfillDeps,
): Promise<FingerprintRow[] | null> {
  if (!isScanProject(ref.projectId)) return [];
  const partition = await deps.resolvePartition(ref);
  if (!deps.isAllowed()) return null;
  if (
    !partition ||
    !isOwnerAvailable(partition.owner, memberOrganizationsNow())
  )
    return [];
  let extracted: ExtractedChat | null | undefined;
  try {
    await deps.readTranscript(
      ref,
      async (messages) => {
        extracted = await extractChatTurns(messages, {
          cutoff,
          slicer: deps.slicer,
        });
      },
      deps.isAllowed,
    );
  } catch (error) {
    const stoppedEarly =
      extracted === null ||
      extracted?.automation === true ||
      extracted?.capped === true;
    if (!stoppedEarly) {
      if (deps.readAgainLater?.(chatKey(ref), error)) return null;
      logMainProcessWarn(
        '[skill-suggestions] backfill transcript read failed',
        { chatId: ref.chatId, reason: failureCode(error) },
      );
      return [];
    }
  }
  if (extracted === undefined) return [];
  if (extracted === null) return null;
  if (extracted.automation) return [];
  const rows: FingerprintRow[] = [];
  let chain: ChatChainFingerprint | null = null;
  for (const turn of extracted.turns) {
    const row = buildTurnFingerprint(
      {
        ...ref,
        userMessageId: turn.userMessageId,
        promptText: turn.text,
        tools: turn.tools,
        createdAt: turn.timestamp,
        status: 'backfill',
      },
      partition,
    );
    if (!row) continue;
    rows.push(row);
    chain = extendChatChain(chain, row) ?? chain;
  }
  if (chain) rows.push(chain);
  return rows;
}

async function namesIn(
  path: string,
  nameOf: (entry: Dirent) => string | null,
): Promise<string[] | null> {
  try {
    return (await readdir(path, { withFileTypes: true })).flatMap(
      (entry) => nameOf(entry) ?? [],
    );
  } catch (error) {
    return isErrnoException(error) && error.code === 'ENOENT' ? [] : null;
  }
}

const directoryName = (entry: Dirent): string | null =>
  entry.isDirectory() ? entry.name : null;
const recordName = (entry: Dirent): string | null =>
  entry.isFile() && entry.name.endsWith('.json')
    ? basename(entry.name, '.json')
    : null;

async function chatScopesOf(
  projectId: string,
): Promise<{ scopes: ChatScope[]; complete: boolean }> {
  const tabs = dirname(getWorkspaceChatTabsFilePath(projectId, 'placeholder'));
  const found = await Promise.all(
    [
      tabs,
      dirname(getWorkspaceChatArchivesFilePath(projectId, 'placeholder')),
      join(dirname(tabs), 'chat-storage-manifests'),
    ].map((path) => namesIn(path, recordName)),
  );
  const keys = new Set(
    found
      .flatMap((names) => names ?? [])
      .filter((key) => !key.startsWith('plan-explore-chats-')),
  );
  return {
    scopes: Array.from(keys, (key) => ({
      projectId,
      worktreeId: worktreeIdForStorageKey(projectId, key),
    })),
    complete: !found.includes(null),
  };
}

function parsedTime(value: string | undefined): number {
  return value === undefined ? Number.NaN : Date.parse(value);
}

function tabActivity(tab: PersistedChatTab, fallback?: string): number {
  const last = tab.transcript?.lastMessageAt;
  if (typeof last === 'number' && Number.isFinite(last)) return last;
  const fallbackAt = parsedTime(fallback);
  return Number.isFinite(fallbackAt) ? fallbackAt : parsedTime(tab.createdAt);
}

function failureCode(error: unknown): string {
  if (error instanceof CanopyOperationError)
    return error.payload.code ?? error.payload.kind;
  if (isErrnoException(error) && error.code) return error.code;
  return error instanceof Error ? error.name : 'unknown';
}

function isScanProject(projectId: string): boolean {
  return (
    isValidId(projectId) &&
    classifyChatScopeProject(projectId) === 'workspace' &&
    historyScope(projectId).workspaceId === projectId
  );
}

async function canReadProject(projectId: string): Promise<boolean | null> {
  if (!isScanProject(projectId)) return false;
  const project = await readWorkspaceOwnership(projectId).catch(
    (error: unknown) => {
      logMainProcessWarn(
        '[skill-suggestions] workspace ownership could not be read',
        {
          projectId,
          reason: failureCode(error),
        },
      );
      return null;
    },
  );
  if (project?.authority === 'absent') return false;
  if (project?.authority !== 'ok') return null;
  return (
    !project.owner || memberOrganizationsNow().has(project.owner.organizationId)
  );
}

function archivedReader(
  projectId: string,
  containerId: string,
): ChatStateV2Backend {
  const directory = getArchivedContainerDir(projectId, containerId);
  const store = new ChatStorageV2(directory, containerId, [
    getArchivedContainerChatsPath(projectId, containerId),
    getArchivedContainerChatArchivesPath(projectId, containerId),
    join(directory, 'chat-journal.jsonl'),
  ]);
  return new ChatStateV2Backend(store, { readOnly: true });
}

export interface ChatEnumerationOptions {
  isAllowed: () => boolean;
  activeSince: number | null;
  containersArchivedSince: number;
}

export interface ChatEnumeration {
  refs: BackfillChatRef[];
  unlistedProjectIds: ReadonlySet<string>;
  complete: boolean;
}

export async function enumerateUserChats(
  options: ChatEnumerationOptions,
): Promise<ChatEnumeration> {
  const refs = new Map<string, BackfillChatRef>();
  const unlistedProjectIds = new Set<string>();
  const cancelled: ChatEnumeration = {
    refs: [],
    unlistedProjectIds,
    complete: false,
  };
  const projectIds = await namesIn(getWorkspacesRootDir(), directoryName);
  let complete = projectIds !== null;
  const unlisted = (
    what: string,
    where: Partial<ChatScope> & { containerId?: string },
    error: unknown,
  ): void => {
    complete = false;
    logMainProcessWarn(`[skill-suggestions] ${what} could not be listed`, {
      ...where,
      reason: failureCode(error),
    });
  };
  const add = (ref: BackfillChatRef): void => {
    if (
      options.activeSince !== null &&
      !(ref.lastActivityAt >= options.activeSince)
    )
      return;
    const key = JSON.stringify([ref.projectId, ref.chatId]);
    if (!refs.has(key)) refs.set(key, ref);
  };
  const addListed = (
    scope: ChatScope,
    chats: readonly ListedChat[],
    source?: BackfillArchiveSource,
  ): void => {
    for (const chat of chats)
      add({ ...scope, ...chat, ...(source && { source }) });
  };
  const { isAllowed } = options;
  for (const projectId of projectIds ?? []) {
    if (!isAllowed()) return cancelled;
    const allowed = await canReadProject(projectId);
    if (!allowed) {
      if (options.activeSince === null) unlistedProjectIds.add(projectId);
      else if (allowed === null) complete = false;
      continue;
    }
    if (!isAllowed()) return cancelled;
    const found = await chatScopesOf(projectId);
    if (!found.complete) complete = false;
    for (const scope of found.scopes) {
      if (!isAllowed()) return cancelled;
      try {
        const { live, archivedChatIds } = await listChats(scope, isAllowed);
        if (options.activeSince === null) {
          addListed(scope, live);
          addListed(
            scope,
            archivedChatIds.map((chatId) => ({ chatId, lastActivityAt: 0 })),
          );
          continue;
        }
        if (live.length > 0) {
          const terminal = await liveTerminalChatIds(scope, isAllowed);
          addListed(
            scope,
            live.filter(({ chatId }) => !terminal.has(chatId)),
          );
        }
        if (archivedChatIds.length > 0 && isAllowed())
          addListed(
            scope,
            await archivedNativeChats(scope),
            'worktree-archive',
          );
      } catch (error) {
        unlisted('a chat folder', scope, error);
      }
    }
    let historyFailure: unknown;
    try {
      for await (const { chatId, metadata: meta, unreadable } of historyRecords(
        projectId,
        'metadata',
        undefined,
        isAllowed,
      )) {
        if (unreadable) historyFailure = historyReadFailure();
        if (meta?.archived !== true) continue;
        const lastActivityAt = [
          meta.lastMessageAt,
          meta.archivedAt,
          meta.createdAt,
        ]
          .map(parsedTime)
          .find((time) => Number.isFinite(time));
        add({
          projectId,
          worktreeId: COWORK_HOME_WORKTREE_ID,
          chatId,
          lastActivityAt: lastActivityAt ?? Number.NaN,
          source: 'cowork-archive',
        });
      }
    } catch (error) {
      historyFailure = error;
    }
    if (historyFailure !== undefined)
      unlisted('an old chat history', { projectId }, historyFailure);
    if (!isAllowed()) return cancelled;
    const containerIds = await withArchivedWorkspaceOperationLock(
      projectId,
      () =>
        namesIn(getArchivedContainersRootDir(projectId), (entry) =>
          isArchiveDeletionAside(entry.name) ? null : directoryName(entry),
        ),
    );
    if (containerIds === null)
      unlisted('the archived workspaces', { projectId }, undefined);
    for (const containerId of containerIds ?? []) {
      if (!isAllowed()) return cancelled;
      let manifest;
      try {
        manifest = await readArchivedContainerManifestIncludingExpired(
          projectId,
          containerId,
        );
      } catch (error) {
        unlisted('an archived workspace', { projectId, containerId }, error);
        continue;
      }
      if (
        manifest.restoredTo ||
        isArchivedContainerExpired(manifest, Date.now()) ||
        !(parsedTime(manifest.archivedAt) >= options.containersArchivedSince)
      )
        continue;
      try {
        if (!isAllowed()) return cancelled;
        const state = await archivedReader(
          projectId,
          containerId,
        ).committedState();
        const entries: Array<{ tab: PersistedChatTab; archivedAt?: string }> = [
          ...state.tabsFile.tabs.map((tab) => ({ tab })),
          ...state.archivesFile.archived,
        ];
        for (const entry of entries) {
          if (!isRecordableTab(entry.tab)) continue;
          add({
            projectId,
            worktreeId: containerId,
            chatId: entry.tab.id,
            lastActivityAt: tabActivity(
              entry.tab,
              entry.archivedAt ?? manifest.archivedAt,
            ),
            source: 'archived-container',
          });
        }
      } catch (error) {
        unlisted('an archived workspace', { projectId, containerId }, error);
      }
    }
  }
  return { refs: Array.from(refs.values()), unlistedProjectIds, complete };
}

const PARTIAL_LISTING_ATTEMPTS = 3;
let partialListings = 0;

export async function listRecentChats(
  now: number,
  isAllowed: () => boolean,
): Promise<BackfillChatRef[] | null> {
  const cutoff = now - BACKFILL_WINDOW_MS;
  const { refs, complete } = await enumerateUserChats({
    isAllowed,
    activeSince: cutoff,
    containersArchivedSince: cutoff,
  });
  if (complete) partialListings = 0;
  else if ((partialListings += 1) < PARTIAL_LISTING_ATTEMPTS) return null;
  return refs
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
    .slice(0, BACKFILL_MAX_CHATS);
}

const readFailures = new Set<string>();

function readAgainLater(key: string, error: unknown): boolean {
  const lasting =
    error instanceof CanopyOperationError &&
    error.payload.kind !== 'unavailable' &&
    error.payload.code !== 'core.chat.history.readFailed' &&
    error.payload.code !== 'core.chat.transcript.page.invalidState';
  if (lasting || readFailures.has(key)) return false;
  readFailures.add(key);
  return true;
}

export async function listRetainedChatIds(
  now: number,
  isAllowed: () => boolean,
): Promise<RetainedChats | null> {
  const { refs, unlistedProjectIds, complete } = await enumerateUserChats({
    isAllowed,
    activeSince: null,
    containersArchivedSince: now - FINGERPRINT_RETENTION_MS,
  });
  if (!complete) return null;
  return {
    chatIds: new Set(refs.map((ref) => ref.chatId)),
    unlistedProjectIds,
  };
}

export async function readChatTranscript<T>(
  ref: Omit<BackfillChatRef, 'lastActivityAt'>,
  consume: (messages: AsyncIterable<PersistedChatMessage>) => Promise<T>,
  isAllowed: () => boolean,
): Promise<T> {
  if (!(await canReadProject(ref.projectId)) || !isAllowed())
    throw historyReadFailure();
  if (ref.source === 'cowork-archive') {
    return consume(historyMessages(ref.projectId, ref.chatId, isAllowed));
  }
  if (ref.source === 'archived-container') {
    const manifest = await readArchivedContainerManifest(
      ref.projectId,
      ref.worktreeId,
    );
    if (manifest.restoredTo || !isAllowed()) throw historyReadFailure();
    return archivedReader(ref.projectId, ref.worktreeId).consumeTranscript(
      ref.chatId,
      false,
      consume,
    );
  }
  return consume(readChatMessages(ref, isAllowed));
}

export const defaultBackfillSources = {
  listChats: listRecentChats,
  readTranscript: readChatTranscript,
  resolvePartition: (
    ref: Omit<BackfillChatRef, 'lastActivityAt'>,
  ): Promise<SkillSuggestionPartition | null> => resolveTurnPartition(ref),
  readAgainLater,
};

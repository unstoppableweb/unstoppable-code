import { readdir } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import type { CoreTerminalClaudeRuntimeState } from '@canopy/protocol/canopy-core';
import { listDaemonChatScopes } from '../canopy-runtime/daemon-chat-commits';
import {
  readTerminalWatcherObservations,
  terminalWatcherObservationsPath,
  type TerminalObservation,
} from '../integration/claude-terminal-transcript-sync';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getClaudeTerminalRuntimeDir } from '../lib/paths';
import { claudeTerminalFate } from './claude-terminal-turn-recovery';
import { readClaudeTerminalChatOnDaemon } from './daemon-claude-terminal-chat-route';
import {
  usesDaemonClaudeTerminalChat,
  type ClaudeTerminalChatTarget,
} from './daemon-claude-terminal-chat-record';

const FIRST_LOOK_MS = 1_000;
const LAST_LOOK_MS = 5 * 60_000;
const ENDED_STATES: ReadonlySet<string> = new Set(['exited', 'error']);
const ACTIVE_STATES: ReadonlySet<string> = new Set(['starting', 'running']);

export interface TerminalWatcherHost {
  isLaunching(projectId: string, worktreeId: string, chatId: string): boolean;
  getState(
    projectId: string,
    worktreeId: string,
    chatId: string,
  ): { readonly turnState: string } | undefined;
  resumePendingObservations(target: ClaudeTerminalChatTarget): Promise<void>;
}

export interface TerminalWatcherRecoveryDependencies {
  readonly host: () => Promise<TerminalWatcherHost>;
  readonly readNotes: (
    chat: ClaudeTerminalChatTarget,
  ) => Promise<readonly TerminalObservation[]>;
  readonly readChat: (chat: ClaudeTerminalChatTarget) => Promise<
    | {
        readonly state?: CoreTerminalClaudeRuntimeState;
        readonly openTurn?: unknown;
      }
    | undefined
  >;
  readonly fate: typeof claudeTerminalFate;
  readonly listNoted: () => Promise<{
    readonly chats: readonly ClaudeTerminalChatTarget[];
    readonly complete: boolean;
  }>;
  readonly firstLookMs: number;
}

const NOTES_SUFFIX = basename(terminalWatcherObservationsPath(''));

const isMissing = (error: unknown): boolean =>
  error instanceof Error &&
  'code' in error &&
  (error.code === 'ENOENT' || error.code === 'ENOTDIR');

async function listNotedChats(): Promise<{
  chats: ClaudeTerminalChatTarget[];
  complete: boolean;
}> {
  let complete = true;
  const scopes = await listDaemonChatScopes({ complete: true }).catch(() => {
    complete = false;
    return listDaemonChatScopes();
  });
  const chats: ClaudeTerminalChatTarget[] = [];
  for (const { workspaceId: projectId, worktreeId } of scopes)
    try {
      const folder = dirname(
        getClaudeTerminalRuntimeDir(projectId, worktreeId, 'chat'),
      );
      for (const name of await readdir(folder))
        if (name.length > NOTES_SUFFIX.length && name.endsWith(NOTES_SUFFIX))
          chats.push({
            projectId,
            worktreeId,
            chatId: name.slice(0, -NOTES_SUFFIX.length),
          });
    } catch (error) {
      if (!isMissing(error)) complete = false;
    }
  return { chats, complete };
}

const electronDependencies: TerminalWatcherRecoveryDependencies = {
  host: async () => {
    const { getClaudeTerminalSessionService } =
      await import('../integration/claude-terminal-session-service');
    return getClaudeTerminalSessionService();
  },
  readNotes: ({ projectId, worktreeId, chatId }) =>
    readTerminalWatcherObservations(
      getClaudeTerminalRuntimeDir(projectId, worktreeId, chatId),
    ),
  readChat: (chat) => readClaudeTerminalChatOnDaemon(chat),
  fate: claudeTerminalFate,
  listNoted: listNotedChats,
  firstLookMs: FIRST_LOOK_MS,
};

let processStartedAt = Date.now() - Math.round(process.uptime() * 1_000);

const NOTE_LIFETIME_MS = 7 * 24 * 60 * 60_000;
const tried = new Set<string>();
const givenUp = new Set<string>();

function isOwed(note: TerminalObservation): boolean {
  if (note.terminalDelivered && (!note.startsChat || note.startedDelivered))
    return false;
  const noted = Date.parse(note.terminalAt ?? note.acceptedAt);
  const since = tried.has(note.id) ? noted : Math.max(noted, processStartedAt);
  if (!(Date.now() - since > NOTE_LIFETIME_MS)) return true;
  if (!givenUp.has(note.id)) {
    givenUp.add(note.id);
    logMainProcessWarn(
      '[claude-terminal] Gave up telling the watchers of a turn after a week:',
      note.id,
    );
  }
  return false;
}

const isClosed = ({ terminalAt }: TerminalObservation): boolean =>
  terminalAt !== undefined;

async function terminalEnd(
  chat: ClaudeTerminalChatTarget,
  appStartedAt: number,
  waited: boolean,
  { readChat, fate }: TerminalWatcherRecoveryDependencies,
): Promise<'ended' | 'open' | 'gone'> {
  const stored = await readChat(chat);
  if (!stored) return 'gone';
  const { state, openTurn } = stored;
  if (!state?.sessionKey || ENDED_STATES.has(state.turnState)) return 'ended';
  if (ACTIVE_STATES.has(state.turnState) || openTurn !== undefined)
    return 'open';
  return (await fate(chat, state, appStartedAt, undefined, waited)) === 'gone'
    ? 'ended'
    : 'open';
}

async function tellOwed(
  chat: ClaudeTerminalChatTarget,
  appStartedAt: number,
  waited: boolean,
  dependencies: TerminalWatcherRecoveryDependencies,
): Promise<'done' | 'again'> {
  const { projectId, worktreeId, chatId } = chat;
  const owed = (await dependencies.readNotes(chat)).filter(isOwed);
  if (owed.length === 0) return 'done';
  const host = await dependencies.host();
  if (host.isLaunching(projectId, worktreeId, chatId)) return 'again';
  const live = host.getState(projectId, worktreeId, chatId);
  const isLive = live !== undefined && !ENDED_STATES.has(live.turnState);
  if (isLive && !owed.some(isClosed)) return 'done';
  if (!isLive && !owed.every(isClosed)) {
    const end = await terminalEnd(chat, appStartedAt, waited, dependencies);
    if (end === 'gone') return 'done';
    if (end === 'open') return 'again';
    if (host.isLaunching(projectId, worktreeId, chatId)) return 'again';
  }
  await host.resumePendingObservations(chat);
  for (const { id } of owed) tried.add(id);
  const left = (await dependencies.readNotes(chat)).filter(isOwed);
  if (!left.some((note) => !isLive || isClosed(note))) return 'done';
  return (await dependencies.readChat(chat)) ? 'again' : 'done';
}

interface Work {
  timer?: ReturnType<typeof setTimeout>;
  running: boolean;
  due: boolean;
  failures: number;
}

const work = new Map<string, Work>();
let stopped = false;
let startup: ReturnType<typeof setTimeout> | undefined;

const waitAfter = (looks: number, firstMs: number): number =>
  Math.min(firstMs * 2 ** Math.min(looks, 20), LAST_LOOK_MS);

export function recoverTerminalWatchers(
  { projectId, worktreeId, chatId }: ClaudeTerminalChatTarget,
  dependencies: TerminalWatcherRecoveryDependencies = electronDependencies,
): void {
  if (stopped || !usesDaemonClaudeTerminalChat()) return;
  const chat = { projectId, worktreeId, chatId };
  const key = JSON.stringify([projectId, worktreeId, chatId]);
  const entry: Work = work.get(key) ?? {
    running: false,
    due: false,
    failures: 0,
  };
  work.set(key, entry);
  if (entry.running) {
    entry.due = true;
    return;
  }
  let looks = 0;
  const next = (): void => {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(
      () => void look(),
      waitAfter(looks, dependencies.firstLookMs),
    );
    entry.timer.unref?.();
  };
  const look = async (): Promise<void> => {
    entry.running = true;
    const outcome = await tellOwed(
      chat,
      processStartedAt,
      looks > 0,
      dependencies,
    ).catch((error: unknown) => {
      entry.failures += 1;
      if (entry.failures === 1)
        logMainProcessWarn(
          '[claude-terminal] Could not tell the watchers of a closed terminal yet:',
          error,
        );
      return 'again' as const;
    });
    entry.running = false;
    if (stopped) return;
    looks = entry.due ? 0 : looks + 1;
    if (outcome === 'again' || entry.due) {
      entry.due = false;
      next();
    } else if (work.get(key) === entry) work.delete(key);
  };
  next();
}

export function recoverTerminalWatchersAtStartup(
  appStartedAt: number,
  dependencies: TerminalWatcherRecoveryDependencies = electronDependencies,
): void {
  if (stopped || !usesDaemonClaudeTerminalChat()) return;
  processStartedAt = appStartedAt;
  let looks = 0;
  const seen = new Set<string>();
  const next = (): void => {
    if (stopped) return;
    startup = setTimeout(
      () => void look(),
      waitAfter(looks, dependencies.firstLookMs),
    );
    startup.unref?.();
  };
  const look = async (): Promise<void> => {
    let failure: unknown;
    try {
      const { chats, complete } = await dependencies.listNoted();
      for (const chat of chats) {
        const key = JSON.stringify([
          chat.projectId,
          chat.worktreeId,
          chat.chatId,
        ]);
        if (seen.has(key)) continue;
        seen.add(key);
        recoverTerminalWatchers(chat, dependencies);
      }
      if (complete) return;
    } catch (error) {
      failure = error;
    }
    if (looks === 0)
      logMainProcessWarn(
        '[claude-terminal] Not every chat an earlier app run left watchers for could be listed yet:',
        failure,
      );
    looks += 1;
    next();
  };
  next();
}

export function stopTerminalWatcherRecovery(): void {
  stopped = true;
  clearTimeout(startup);
  for (const { timer } of Array.from(work.values())) clearTimeout(timer);
  work.clear();
}

import { isCustomBotProject } from '@canopy/protocol/chat-targets';
import {
  listedScopes,
  readDaemonChatScopes,
  type DaemonChatScopeList,
} from '../canopy-runtime/daemon-chat-commits';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isChatStateConstructionAdmitted } from './chat-state-construction-gate';
import { logsFailure } from './daemon-chat-scope-projector';
import {
  onDaemonChatProjectChanged,
  onDaemonChatScopeChanged,
} from './daemon-chat-turn-ends';
import {
  electronDaemonTurnReads,
  type DaemonTurnReads,
} from './daemon-chat-turn-outcome';
import {
  createDaemonChatWatcherFacts,
  type DaemonChatScopeFacts,
  type DaemonChatStart,
  type DaemonChatTurnEnd,
} from './daemon-chat-watcher-facts';

interface ScopeKey {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface DaemonChatRef extends ScopeKey {
  readonly chatId: string;
}

export interface ArmedChatWatcher {
  readonly id: string;
  readonly event: 'done' | 'started';
  readonly projectId: string;
  readonly worktreeId?: string;
  readonly chatId?: string;
  readonly inputId?: string;
  readonly endsWithChat?: true;
  readonly armedAt: number;
}

export type DaemonChatWatcherAnswer = 'fired' | 'passed' | 'later';

export interface DaemonChatWatcherHost {
  armed(): Promise<readonly ArmedChatWatcher[]>;
  mayRead(watcher: ArmedChatWatcher): Promise<'yes' | 'no' | 'later'>;
  hasTask(scope: ScopeKey): Promise<boolean | undefined>;
  done(
    watcher: ArmedChatWatcher,
    chat: DaemonChatRef,
    end: DaemonChatTurnEnd,
  ): Promise<DaemonChatWatcherAnswer>;
  started(
    watcher: ArmedChatWatcher,
    chat: DaemonChatRef,
    start: DaemonChatStart,
  ): Promise<DaemonChatWatcherAnswer>;
}

export interface DaemonChatWatcherSourceDeps {
  readonly reads?: DaemonTurnReads;
  readonly listScopes?: () => Promise<DaemonChatScopeList>;
  readonly mainOwnsChats?: () => boolean;
  readonly retryDelayMs?: (failures: number) => number;
  readonly recheckMs?: number;
  readonly now?: () => number;
  readonly warn?: (message: string, error: unknown) => void;
}

export interface DaemonChatWatcherSource {
  armedChanged(): void;
  stop(): void;
}

const RETRY_MS = 2_000;
const RETRY_MAX_MS = 5 * 60_000;
const RECHECK_MS = 60_000;

const keyOf = ({ projectId, worktreeId }: ScopeKey): string =>
  JSON.stringify([projectId, worktreeId]);

const inScope = (watcher: ArmedChatWatcher, scope: ScopeKey): boolean =>
  watcher.projectId === scope.projectId &&
  (watcher.worktreeId === undefined || watcher.worktreeId === scope.worktreeId);

type WatchedCheck = (chat: DaemonChatRef) => boolean;

let watched: WatchedCheck | null = null;
let running: WatchedCheck | null = null;

export function isDaemonChatWatcherSourceRunning(): boolean {
  return running !== null;
}

export function isDaemonChatWatched(chat: DaemonChatRef): boolean {
  return watched?.(chat) ?? false;
}

interface ScopeWork {
  readonly scope: ScopeKey;
  due: boolean;
  running: boolean;
  failures: number;
  timer?: ReturnType<typeof setTimeout>;
}

type Pass = 'settled' | 'waiting' | 'later';

class AskAgain extends Error {}

export function installDaemonChatWatcherSource(
  host: DaemonChatWatcherHost,
  deps: DaemonChatWatcherSourceDeps = {},
): DaemonChatWatcherSource {
  if ((deps.mainOwnsChats ?? isChatStateConstructionAdmitted)())
    return { armedChanged: () => undefined, stop: () => undefined };

  const reads = deps.reads ?? electronDaemonTurnReads;
  const listScopes =
    deps.listScopes ??
    ((): Promise<DaemonChatScopeList> => readDaemonChatScopes());
  const now = deps.now ?? Date.now;
  const warn = deps.warn ?? logMainProcessWarn;
  const recheckMs = deps.recheckMs ?? RECHECK_MS;
  const retryDelayMs =
    deps.retryDelayMs ??
    ((failures: number): number =>
      Math.min(RETRY_MS * 3 ** Math.min(failures - 1, 6), RETRY_MAX_MS));

  const facts = createDaemonChatWatcherFacts(reads);
  let armed = new Map<string, ArmedChatWatcher>();
  const passed = new Map<string, Set<string>>();
  const tooOld = new Map<string, Set<string>>();
  const missing = new Set<string>();
  const denied = new Set<string>();
  const follows = new Map<string, () => void>();
  const work = new Map<string, ScopeWork>();
  let stopped = false;

  const later = (
    run: () => void,
    ms: number,
  ): ReturnType<typeof setTimeout> => {
    const timer = setTimeout(run, ms);
    timer.unref?.();
    return timer;
  };

  const passedBy = ({ id }: ArmedChatWatcher, inputId: string): boolean =>
    passed.get(id)?.has(inputId) === true;

  const settle = (
    watcher: ArmedChatWatcher,
    inputId: string,
    answer: DaemonChatWatcherAnswer,
  ): boolean => {
    if (answer === 'later') throw new AskAgain();
    if (answer === 'fired') {
      armed.delete(watcher.id);
      return true;
    }
    const seen = passed.get(watcher.id) ?? new Set<string>();
    passed.set(watcher.id, seen.add(inputId));
    return false;
  };

  const mayRead = async (watcher: ArmedChatWatcher): Promise<boolean> => {
    const answer = await host.mayRead(watcher);
    if (answer === 'later') throw new AskAgain();
    if (answer === 'no') denied.add(watcher.id);
    else denied.delete(watcher.id);
    return answer === 'yes';
  };

  const tellGone = async (
    watcher: ArmedChatWatcher,
    scope: ScopeKey,
    gone: 'chat' | 'task',
  ): Promise<Pass> => {
    const { chatId, inputId } = watcher;
    if (chatId === undefined || inputId === undefined) return 'settled';
    if (passedBy(watcher, inputId)) return 'settled';
    settle(
      watcher,
      inputId,
      await host.done(
        watcher,
        { ...scope, chatId },
        { inputId, outcome: 'cancelled', gone },
      ),
    );
    return 'settled';
  };

  const tellDone = async (
    watcher: ArmedChatWatcher,
    scope: ScopeKey,
    state: DaemonChatScopeFacts,
  ): Promise<Pass> => {
    const { chatId, inputId } = watcher;
    if (chatId === undefined) return 'settled';
    if (!state.hasChat(chatId)) {
      if (watcher.endsWithChat) return tellGone(watcher, scope, 'chat');
      if (watcher.worktreeId !== undefined && !missing.has(watcher.id)) {
        missing.add(watcher.id);
        warn(
          `[chat-watchers] Watcher ${watcher.id} waits for a chat that is not in its task`,
          undefined,
        );
      }
      return 'settled';
    }
    const chat = { ...scope, chatId };
    if (inputId !== undefined) {
      if (passedBy(watcher, inputId)) return 'settled';
      if (state.isOpen(chatId, inputId)) return 'waiting';
      if (!(await mayRead(watcher))) return 'settled';
      const end = await state.endOf(chatId, inputId);
      if (!end) return watcher.endsWithChat ? 'waiting' : 'settled';
      settle(watcher, inputId, await host.done(watcher, chat, end));
      return 'settled';
    }
    if (!state.mayHaveRun(chatId)) return 'settled';
    if (!(await mayRead(watcher))) return 'settled';
    for (const end of await state.ends(chatId)) {
      if (passedBy(watcher, end.inputId)) continue;
      const run = end.run ?? end.inputId;
      const old = tooOld.get(watcher.id) ?? new Set<string>();
      if (end.at < watcher.armedAt) tooOld.set(watcher.id, old.add(run));
      if (old.has(run)) continue;
      if (settle(watcher, end.inputId, await host.done(watcher, chat, end)))
        return 'settled';
    }
    return state.isOpen(chatId) ? 'waiting' : 'settled';
  };

  const tellStarted = async (
    watcher: ArmedChatWatcher,
    scope: ScopeKey,
    state: DaemonChatScopeFacts,
  ): Promise<Pass> => {
    const chatIds = state.startedChatIds();
    if (chatIds.length === 0 || !(await mayRead(watcher))) return 'settled';
    const found: DaemonChatStart[] = [];
    for (const chatId of chatIds) {
      const start = await state.startOf(chatId, watcher.armedAt);
      if (start && !passedBy(watcher, start.inputId)) found.push(start);
    }
    for (const start of found.sort((a, b) => a.at - b.at)) {
      const chat = { ...scope, chatId: start.chatId };
      if (
        settle(watcher, start.inputId, await host.started(watcher, chat, start))
      )
        break;
    }
    return 'settled';
  };

  const tellEach = async (
    watchers: readonly ArmedChatWatcher[],
    tell: (watcher: ArmedChatWatcher) => Promise<Pass>,
  ): Promise<Pass> => {
    let result: Pass = 'settled';
    for (const watcher of watchers) {
      if (stopped || armed.get(watcher.id) !== watcher) continue;
      try {
        const answer = await tell(watcher);
        if (answer === 'waiting' && result === 'settled') result = answer;
      } catch (error) {
        result = 'later';
        if (!(error instanceof AskAgain))
          warn('[chat-watchers] A watcher could not be told now', error);
      }
    }
    return result;
  };

  const passWithoutChats = async (
    scope: ScopeKey,
    watchers: readonly ArmedChatWatcher[],
  ): Promise<Pass> => {
    const ending = watchers.filter(({ endsWithChat }) => endsWithChat);
    if (ending.length === 0) return 'settled';
    const exists = await host.hasTask(scope);
    if (exists === undefined) return 'later';
    if (exists) return 'waiting';
    return tellEach(ending, (watcher) => tellGone(watcher, scope, 'task'));
  };

  const pass = async (scope: ScopeKey): Promise<Pass> => {
    const watchers = [...armed.values()].filter((each) => inScope(each, scope));
    if (watchers.length === 0) return 'settled';
    const readAt = now();
    const committed = await reads.committed(scope);
    if (!committed) return passWithoutChats(scope, watchers);
    const state = facts.of(scope, committed, readAt);
    return tellEach(watchers, (watcher) =>
      watcher.event === 'done'
        ? tellDone(watcher, scope, state)
        : tellStarted(watcher, scope, state),
    );
  };

  const run = async (entry: ScopeWork): Promise<void> => {
    if (entry.running || stopped) return;
    entry.running = true;
    let result: Pass = 'settled';
    while (entry.due && !stopped) {
      entry.due = false;
      clearTimeout(entry.timer);
      entry.timer = undefined;
      try {
        result = await pass(entry.scope);
      } catch (error) {
        result = 'later';
        if (logsFailure(entry.failures + 1))
          warn('[chat-watchers] The watched chats could not be read', error);
      }
    }
    entry.running = false;
    entry.failures = result === 'later' ? entry.failures + 1 : 0;
    if (stopped || result === 'settled') return;
    entry.timer = later(
      () => check(entry.scope),
      result === 'later' ? retryDelayMs(entry.failures) : recheckMs,
    );
  };

  const check = ({ projectId, worktreeId }: ScopeKey): void => {
    if (stopped) return;
    const scope = { projectId, worktreeId };
    const key = keyOf(scope);
    const entry: ScopeWork = work.get(key) ?? {
      scope,
      due: false,
      running: false,
      failures: 0,
    };
    work.set(key, entry);
    entry.due = true;
    void run(entry);
  };

  const follow = (): void => {
    const wanted = new Map<string, () => () => void>();
    for (const { projectId, worktreeId } of armed.values())
      if (worktreeId === undefined)
        wanted.set(JSON.stringify([projectId]), () =>
          onDaemonChatProjectChanged(projectId, check),
        );
      else {
        const scope = { projectId, worktreeId };
        wanted.set(keyOf(scope), () =>
          onDaemonChatScopeChanged(scope, () => check(scope)),
        );
      }
    for (const [key, unfollow] of Array.from(follows))
      if (!wanted.has(key)) {
        follows.delete(key);
        unfollow();
      }
    for (const [key, start] of wanted)
      if (!follows.has(key)) follows.set(key, start());
  };

  let refreshing = false;
  let refreshDue = false;
  let refreshFailures = 0;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  const unlisted = new Set<string>();
  let unlistedFailures = 0;
  let unlistedTimer: ReturnType<typeof setTimeout> | undefined;

  const checkProjects = async (
    projects: ReadonlySet<string>,
  ): Promise<void> => {
    const listed = listedScopes(await listScopes());
    for (const scope of listed.scopes)
      if (projects.has(scope.workspaceId))
        check({ projectId: scope.workspaceId, worktreeId: scope.worktreeId });
    if (listed.missing === undefined) return;
    for (const projectId of projects)
      if (isCustomBotProject(projectId)) unlisted.add(projectId);
  };

  const lookAgain = (): void => {
    if (unlisted.size === 0 || unlistedTimer !== undefined || stopped) return;
    unlistedFailures += 1;
    unlistedTimer = later(() => {
      unlistedTimer = undefined;
      const projects = new Set(
        [...unlisted].filter((projectId) =>
          [...armed.values()].some(
            (watcher) =>
              watcher.worktreeId === undefined &&
              watcher.projectId === projectId,
          ),
        ),
      );
      unlisted.clear();
      if (projects.size === 0) {
        unlistedFailures = 0;
        return;
      }
      void checkProjects(projects).then(
        () => {
          if (unlisted.size === 0) unlistedFailures = 0;
          lookAgain();
        },
        (error: unknown) => {
          for (const projectId of projects) unlisted.add(projectId);
          if (logsFailure(unlistedFailures))
            warn('[chat-watchers] The tasks could not be listed', error);
          lookAgain();
        },
      );
    }, retryDelayMs(unlistedFailures));
  };

  const readArmed = async (): Promise<void> => {
    const rows = await host.armed();
    if (stopped) return;
    const known = armed;
    armed = new Map(
      rows.map((row) => {
        const before = known.get(row.id);
        return [
          row.id,
          before && JSON.stringify(before) === JSON.stringify(row)
            ? before
            : row,
        ];
      }),
    );
    for (const notes of [passed, tooOld, missing])
      for (const id of Array.from(notes.keys()))
        if (!armed.has(id)) notes.delete(id);
    for (const id of Array.from(denied)) if (!armed.has(id)) denied.delete(id);
    follow();
    const fresh = [...armed.values()].filter(
      (watcher) => known.get(watcher.id) !== watcher,
    );
    const projects = new Set<string>();
    for (const { projectId, worktreeId } of fresh)
      if (worktreeId === undefined) projects.add(projectId);
      else check({ projectId, worktreeId });
    if (projects.size === 0) return;
    try {
      await checkProjects(projects);
    } catch (error) {
      for (const { id, worktreeId } of fresh)
        if (worktreeId === undefined) armed.delete(id);
      throw error;
    }
    lookAgain();
  };

  const armedChanged = (): void => {
    refreshDue = true;
    if (refreshing || stopped) return;
    refreshing = true;
    clearTimeout(refreshTimer);
    void (async (): Promise<void> => {
      while (refreshDue && !stopped) {
        refreshDue = false;
        try {
          await readArmed();
          refreshFailures = 0;
          if (!stopped) running = isWatched;
        } catch (error) {
          refreshFailures += 1;
          if (logsFailure(refreshFailures))
            warn('[chat-watchers] The set watchers could not be read', error);
          refreshTimer = later(armedChanged, retryDelayMs(refreshFailures));
        }
      }
      refreshing = false;
    })();
  };

  const isWatched = ({ chatId, ...scope }: DaemonChatRef): boolean =>
    [...armed.values()].some(
      (watcher) =>
        watcher.event === 'done' &&
        watcher.chatId === chatId &&
        inScope(watcher, scope) &&
        !denied.has(watcher.id) &&
        !(watcher.inputId !== undefined && passedBy(watcher, watcher.inputId)),
    );
  watched = isWatched;
  armedChanged();

  return {
    armedChanged,
    stop: (): void => {
      stopped = true;
      if (watched === isWatched) watched = null;
      if (running === isWatched) running = null;
      clearTimeout(refreshTimer);
      clearTimeout(unlistedTimer);
      for (const { timer } of Array.from(work.values())) clearTimeout(timer);
      for (const unfollow of Array.from(follows.values())) unfollow();
      follows.clear();
    },
  };
}

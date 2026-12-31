import { untilCallAborted } from '@canopy/core-runtime';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  CORE_CHAT_SCOPE_READ_ONLY_CODE,
  CORE_TERMINAL_CLAUDE_LOST_UNSUPPORTED_CODE,
  CORE_TERMINAL_CLAUDE_NO_SESSION_KEY,
  type CoreTerminalClaudeLostStatus,
  type CoreTerminalClaudeOpenTurn,
  type CoreTerminalClaudeRuntimeState,
  type WorkerTerminalListResult,
} from '@canopy/protocol/canopy-core';
import { chatKey } from './claude-terminal-keys';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { resolveWorktreeTargetIds } from '../lib/resolve-worktree';
import {
  endLostTerminalTurnOnDaemon,
  isDaemonOutage,
  recordClaudeTerminalOutcome,
  usesDaemonClaudeTerminalChat,
  type ClaudeTerminalChatTarget,
} from './daemon-claude-terminal-chat-record';

export type ClaudeTerminalFate = 'running' | 'gone' | 'unknown';

export interface DaemonClaudeTerminal {
  readonly terminalId: string;
  readonly scope: WorkerTerminalListResult['items'][number]['scope'];
  readonly kind: WorkerTerminalListResult['items'][number]['kind'];
  readonly ours: boolean;
}

export interface DaemonTerminalList {
  readonly terminals: readonly DaemonClaudeTerminal[];
  readonly epoch: string;
}

export type DaemonTerminalRelease = 'stopped' | 'untraced' | 'unknown';

export interface ClaudeTerminalTurnRecoveryDependencies {
  readonly now: () => number;
  readonly hosts: (chat: ClaudeTerminalChatTarget) => Promise<boolean>;
  readonly drives: (
    chat: ClaudeTerminalChatTarget,
    terminalId: string | undefined,
  ) => Promise<boolean>;
  readonly drivesTerminal: (terminalId: string) => Promise<boolean>;
  readonly mayRunTurn: (
    chat: ClaudeTerminalChatTarget,
    userMessageId: string,
  ) => Promise<boolean>;
  readonly flushTerminal: (chat: ClaudeTerminalChatTarget) => Promise<void>;
  readonly runsTurn: (chat: ClaudeTerminalChatTarget) => Promise<boolean>;
  readonly daemonTerminals: () => Promise<DaemonTerminalList>;
  readonly releaseTerminal: (
    terminalId: string,
    epoch: string,
  ) => Promise<DaemonTerminalRelease>;
  readonly worktreeGone: (scope: ChatScope) => Promise<boolean>;
  readonly listChats: (
    scope: ChatScope,
  ) => Promise<readonly ClaudeTerminalChatTarget[]>;
  readonly readChat: (
    chat: ClaudeTerminalChatTarget,
    signal?: AbortSignal,
  ) => Promise<StoredTerminalChat>;
  readonly endTurn: typeof endLostTerminalTurnOnDaemon;
}

export interface ChatScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface StoredTerminalChat {
  readonly state?: CoreTerminalClaudeRuntimeState;
  readonly openTurn?: CoreTerminalClaudeOpenTurn;
}

const MARKED_STATES: ReadonlySet<string> = new Set(['starting', 'running']);
const ENDED_STATES: ReadonlySet<string> = new Set(['exited', 'error']);

function mayRun(
  state: CoreTerminalClaudeRuntimeState,
  openTurn: CoreTerminalClaudeOpenTurn | undefined,
): boolean {
  return (
    MARKED_STATES.has(state.turnState) ||
    (openTurn !== undefined && !ENDED_STATES.has(state.turnState))
  );
}
const CLOCK_MARGIN_MS = 2_000;
const NO_SESSION = CORE_TERMINAL_CLAUDE_NO_SESSION_KEY;
const STOP_READ_MS = 2_000;
const EMPTY_CONFIRM_MS = 2_000;

const stopsInProgress = new Map<string, number>();

function stopInProgress(chat: ClaudeTerminalChatTarget): boolean {
  return stopsInProgress.has(chatKey(chat));
}

const emptySince = new Map<string, number>();

function mayBelongTo(
  { projectId, worktreeId }: ClaudeTerminalChatTarget,
  { scope }: DaemonClaudeTerminal,
): boolean {
  const target = resolveWorktreeTargetIds(projectId, worktreeId);
  return (
    target === null ||
    (scope.workspaceId === target.projectId &&
      (scope.worktreeId === undefined ||
        scope.worktreeId === target.worktreeId))
  );
}

async function storedTerminalFate(
  chat: ClaudeTerminalChatTarget,
  terminalId: string,
  { terminals, epoch }: DaemonTerminalList,
  {
    releaseTerminal,
  }: Pick<ClaudeTerminalTurnRecoveryDependencies, 'releaseTerminal'>,
): Promise<ClaudeTerminalFate> {
  const listed = terminals.find((each) => each.terminalId === terminalId);
  if (listed)
    return listed.kind === 'managed' && mayBelongTo(chat, listed)
      ? 'running'
      : 'unknown';
  return (await releaseTerminal(terminalId, epoch)) === 'unknown'
    ? 'unknown'
    : 'gone';
}

function othersMayRun(
  chat: ClaudeTerminalChatTarget,
  terminals: readonly DaemonClaudeTerminal[],
): boolean {
  return terminals.some(
    (each) => !each.ours && each.kind === 'managed' && mayBelongTo(chat, each),
  );
}

function noTerminalTwice(
  chat: ClaudeTerminalChatTarget,
  terminals: readonly DaemonClaudeTerminal[],
  at: number,
): boolean {
  const key = chatKey(chat);
  if (othersMayRun(chat, terminals)) {
    emptySince.delete(key);
    return false;
  }
  const since = emptySince.get(key);
  if (since === undefined || at < since) {
    emptySince.set(key, at);
    return false;
  }
  return at - since >= EMPTY_CONFIRM_MS;
}

async function othersGone(
  chat: ClaudeTerminalChatTarget,
  terminalIds: readonly (string | undefined)[],
  dependencies: Pick<
    ClaudeTerminalTurnRecoveryDependencies,
    'drivesTerminal' | 'daemonTerminals' | 'releaseTerminal'
  >,
): Promise<boolean> {
  const left: string[] = [];
  for (const id of new Set(terminalIds))
    if (id !== undefined && !(await dependencies.drivesTerminal(id)))
      left.push(id);
  if (left.length === 0) return true;
  const listed = await dependencies.daemonTerminals();
  for (const id of left)
    if ((await storedTerminalFate(chat, id, listed, dependencies)) !== 'gone')
      return false;
  return true;
}

export async function claudeTerminalFate(
  chat: ClaudeTerminalChatTarget,
  stored: Pick<CoreTerminalClaudeRuntimeState, 'terminalId' | 'startedAt'>,
  appStartedAt: number,
  dependencies: Pick<
    ClaudeTerminalTurnRecoveryDependencies,
    'now' | 'hosts' | 'drives' | 'daemonTerminals' | 'releaseTerminal'
  > = electronDependencies,
  waited = false,
): Promise<ClaudeTerminalFate> {
  const { now, hosts, drives, daemonTerminals } = dependencies;
  try {
    if (await hosts(chat)) return 'running';
    if (stored.startedAt === undefined || stored.startedAt >= appStartedAt)
      return 'unknown';
    if (!waited && stored.startedAt > appStartedAt - CLOCK_MARGIN_MS)
      return 'unknown';
    if (await drives(chat, stored.terminalId)) return 'running';
    const listed = await daemonTerminals();
    if (await hosts(chat)) return 'running';
    if (stored.terminalId !== undefined)
      return await storedTerminalFate(
        chat,
        stored.terminalId,
        listed,
        dependencies,
      );
    return noTerminalTwice(chat, listed.terminals, now()) ? 'gone' : 'unknown';
  } catch {
    return 'unknown';
  }
}

async function listDaemonTerminals(): Promise<DaemonTerminalList> {
  const [{ daemonTerminalSession }, { workerTerminal }] = await Promise.all([
    import('./daemon-terminal-route'),
    import('./worker-terminal'),
  ]);
  const session = await daemonTerminalSession();
  const epoch = session.identity.daemonEpoch;
  const terminals: DaemonClaudeTerminal[] = [];
  let cursor: string | null = null;
  do {
    const page: WorkerTerminalListResult = await session.query(
      'worker.terminal.list',
      {
        states: ['starting', 'running'],
        pageSize: 500,
        ...(cursor ? { cursor } : {}),
      },
    );
    for (const { terminalId, scope, kind } of page.items)
      terminals.push({
        terminalId,
        scope,
        kind,
        ours: workerTerminal.daemonTerminals?.has(terminalId) === true,
      });
    cursor = page.nextCursor;
  } while (cursor !== null);
  if ((await daemonTerminalSession()).identity.daemonEpoch !== epoch)
    throw new Error('core-daemon restarted while its terminals were listed.');
  return { terminals, epoch };
}

async function releaseDaemonTerminal(
  terminalId: string,
  epoch: string,
): Promise<DaemonTerminalRelease> {
  const { daemonTerminalSession } = await import('./daemon-terminal-route');
  const before = await daemonTerminalSession();
  if (before.identity.daemonEpoch !== epoch) return 'unknown';
  const { released } = await before.instruction('worker.terminal.release', {
    terminalId,
  });
  const after = await daemonTerminalSession();
  if (after.identity.daemonEpoch !== epoch) return 'unknown';
  return released ? 'stopped' : 'untraced';
}

function errorPayload(error: unknown): { kind?: unknown; code?: unknown } {
  const payload: unknown =
    typeof error === 'object' && error !== null && 'payload' in error
      ? error.payload
      : undefined;
  return typeof payload === 'object' && payload !== null ? payload : {};
}

const electronDependencies: ClaudeTerminalTurnRecoveryDependencies = {
  now: () => Date.now(),
  hosts: async ({ projectId, worktreeId, chatId }) => {
    const { getClaudeTerminalSessionService } =
      await import('../integration/claude-terminal-session-service');
    const service = getClaudeTerminalSessionService();
    if (service.isLaunching(projectId, worktreeId, chatId)) return true;
    const state = service.getState(projectId, worktreeId, chatId);
    return state !== undefined && !ENDED_STATES.has(state.turnState);
  },
  drives: async ({ projectId, worktreeId, chatId }, terminalId) => {
    const { getClaudeTerminalSessionService } =
      await import('../integration/claude-terminal-session-service');
    const service = getClaudeTerminalSessionService();
    return [
      terminalId,
      service.getState(projectId, worktreeId, chatId)?.terminalId,
    ].some(
      (id) => id !== undefined && service.getChatForTerminal(id) !== undefined,
    );
  },
  drivesTerminal: async (terminalId) => {
    const { getClaudeTerminalSessionService } =
      await import('../integration/claude-terminal-session-service');
    return (
      getClaudeTerminalSessionService().getChatForTerminal(terminalId) !==
      undefined
    );
  },
  mayRunTurn: async ({ projectId, worktreeId, chatId }, userMessageId) => {
    const { getClaudeTerminalSessionService } =
      await import('../integration/claude-terminal-session-service');
    return getClaudeTerminalSessionService().mayRunTerminalTurn({
      projectId,
      worktreeId,
      chatId,
      userMessageId,
    });
  },
  flushTerminal: async (chat) => {
    const { readClaudeTerminalState } =
      await import('../canopy-runtime/daemon-claude-terminal-route');
    await readClaudeTerminalState(chat);
  },
  runsTurn: async (chat) => {
    const { hasChatTurnToStop } = await import('../lib/chat-turn-stop');
    return hasChatTurnToStop(chat);
  },
  daemonTerminals: listDaemonTerminals,
  releaseTerminal: releaseDaemonTerminal,
  worktreeGone: async ({ projectId, worktreeId }) => {
    try {
      const target = resolveWorktreeTargetIds(projectId, worktreeId);
      if (target === null) return false;
      const { terminalWorktreeExists } = await import('./persistence');
      return (
        (await terminalWorktreeExists(target.projectId, target.worktreeId)) ===
        false
      );
    } catch {
      return false;
    }
  },
  listChats: async (scope) => {
    const { readSessionChatScope } =
      await import('../services/session-chat-scope-reads');
    const { tabsFile } = await readSessionChatScope(
      scope.projectId,
      scope.worktreeId,
      undefined,
      { askOnce: true },
    );
    return tabsFile.tabs.flatMap((tab) =>
      tab.kind === 'file' ||
      tab.readOnly ||
      (tab.providerType !== undefined && tab.providerType !== 'claude')
        ? []
        : [{ ...scope, chatId: tab.id }],
    );
  },
  readChat: async (target, signal) => {
    const read = { kind: 'chat' } as const;
    const { state, chat } = await recordClaudeTerminalOutcome(
      target,
      NO_SESSION,
      read,
      signal,
    );
    return { state, openTurn: chat?.openTurn };
  },
  endTurn: endLostTerminalTurnOnDaemon,
};

const FINAL_REFUSALS: ReadonlySet<unknown> = new Set([
  'permission_denied',
  'invalid_argument',
]);

const FINAL_PRECONDITIONS: ReadonlySet<unknown> = new Set([
  CORE_CHAT_SCOPE_READ_ONLY_CODE,
  'core.terminal.claude.retiredScope',
]);

function isRefusedForGood(error: unknown): boolean {
  const { kind, code } = errorPayload(error);
  return (
    FINAL_REFUSALS.has(kind) ||
    (kind === 'failed_precondition' && FINAL_PRECONDITIONS.has(code))
  );
}

async function isFinalRefusal(
  error: unknown,
  scope: ChatScope,
  {
    worktreeGone,
  }: Pick<ClaudeTerminalTurnRecoveryDependencies, 'worktreeGone'>,
): Promise<boolean> {
  if (isRefusedForGood(error)) return true;
  if (errorPayload(error).kind !== 'not_found') return false;
  try {
    return await worktreeGone(scope);
  } catch {
    return false;
  }
}

type ReportAnswer = CoreTerminalClaudeLostStatus | 'main' | 'unsupported';

async function reportLost(
  {
    runsTurn,
    endTurn,
  }: Pick<ClaudeTerminalTurnRecoveryDependencies, 'runsTurn' | 'endTurn'>,
  ...[chat, sessionKey, turn]: Parameters<typeof endLostTerminalTurnOnDaemon>
): Promise<ReportAnswer> {
  if (await runsTurn(chat)) return 'main';
  try {
    return await endTurn(chat, sessionKey, turn);
  } catch (error) {
    const { kind, code } = errorPayload(error);
    if (
      kind !== 'invalid_argument' &&
      code !== CORE_TERMINAL_CLAUDE_LOST_UNSUPPORTED_CODE
    )
      throw error;
    logMainProcessWarn(
      '[claude-terminal] This core-daemon does not end the turn a closed terminal left:',
      error,
    );
    return 'unsupported';
  }
}

interface WaitingChat {
  firstTerminalId?: string;
  openedAgain?: boolean;
}

async function recoverChat(
  chat: ClaudeTerminalChatTarget,
  appStartedAt: number,
  dependencies: ClaudeTerminalTurnRecoveryDependencies,
  waited: boolean,
  memory: WaitingChat,
): Promise<'settled' | 'again' | 'unsupported'> {
  const { hosts, readChat, mayRunTurn } = dependencies;
  if (stopInProgress(chat)) return 'again';
  const { state, openTurn } = await readChat(chat);
  if (!state?.sessionKey) return 'settled';
  memory.firstTerminalId ??= state.terminalId;
  memory.openedAgain ??=
    state.startedAt !== undefined && state.startedAt >= appStartedAt;
  const sessionKey = isValidId(state.sessionKey) ? state.sessionKey : undefined;
  if (sessionKey === undefined)
    warnNotSettled(new Error('The stored terminal session key is invalid.'));
  const report = async (
    reported: string,
    userMessageId?: string,
  ): Promise<'settled' | 'again' | 'unsupported'> => {
    const answer = await reportLost(dependencies, chat, reported, {
      turnStartedBefore: appStartedAt,
      reason: 'lost',
      ...(userMessageId !== undefined && { userMessageId }),
    });
    if (answer === 'unsupported') return answer;
    if (answer === 'live' || answer === 'main') return 'again';
    if (answer === 'newer' && userMessageId !== undefined)
      return (await readChat(chat)).openTurn?.userMessageId === userMessageId
        ? 'again'
        : 'settled';
    return 'settled';
  };
  if (mayRun(state, openTurn)) {
    const fate = await claudeTerminalFate(
      chat,
      state,
      appStartedAt,
      dependencies,
      waited,
    );
    if (fate === 'unknown') return 'again';
    if (fate === 'gone' && sessionKey !== undefined)
      return stopInProgress(chat) || (await hosts(chat))
        ? 'again'
        : report(sessionKey);
    if (fate === 'running' && !(await hosts(chat))) return 'again';
  }
  if (!openTurn || openTurn.startedAt >= appStartedAt) return 'settled';
  if (await mayRunTurn(chat, openTurn.userMessageId)) return 'again';
  if (
    !(await othersGone(
      chat,
      [memory.firstTerminalId, state.terminalId],
      dependencies,
    ))
  )
    return 'again';
  if (
    memory.openedAgain &&
    othersMayRun(chat, (await dependencies.daemonTerminals()).terminals)
  )
    return 'again';
  if (stopInProgress(chat) || (await mayRunTurn(chat, openTurn.userMessageId)))
    return 'again';
  return report(NO_SESSION, openTurn.userMessageId);
}

const FIRST_RECHECK_MS = 5_000;
const LAST_RECHECK_MS = 60_000;

export async function recoverClaudeTerminalTurns(
  scopes: readonly ChatScope[],
  appStartedAt: number,
  dependencies: ClaudeTerminalTurnRecoveryDependencies = electronDependencies,
  delayMs: number = FIRST_RECHECK_MS,
): Promise<void> {
  if (!usesDaemonClaudeTerminalChat()) return;
  let unread = [...scopes];
  let waiting: ClaudeTerminalChatTarget[] = [];
  let warned = false;
  let waited = false;
  const memories = new Map<string, WaitingChat>();
  const memoryOf = (chat: ClaudeTerminalChatTarget): WaitingChat => {
    const key = chatKey(chat);
    const known = memories.get(key);
    if (known) return known;
    const memory: WaitingChat = {};
    memories.set(key, memory);
    return memory;
  };
  const mayPass = async (
    error: unknown,
    { projectId, worktreeId }: ChatScope,
  ): Promise<boolean> => {
    const final = await isFinalRefusal(
      error,
      { projectId, worktreeId },
      dependencies,
    );
    if (final || !warned) warnNotSettled(error);
    warned ||= !final;
    return !final;
  };
  const round = async (): Promise<void> => {
    const [scopesNow, chatsNow] = [unread, waiting];
    unread = [];
    waiting = [];
    for (const scope of scopesNow)
      try {
        chatsNow.push(...(await dependencies.listChats(scope)));
      } catch (error) {
        if (await mayPass(error, scope)) unread.push(scope);
      }
    for (const chat of chatsNow)
      try {
        const outcome = await recoverChat(
          chat,
          appStartedAt,
          dependencies,
          waited,
          memoryOf(chat),
        );
        if (outcome === 'unsupported') {
          unread = [];
          waiting = [];
          return;
        }
        if (outcome === 'again') waiting.push(chat);
      } catch (error) {
        if (await mayPass(error, chat)) waiting.push(chat);
      }
  };
  const next = async (wait: number): Promise<void> => {
    await round();
    waited = true;
    if (unread.length + waiting.length === 0) return;
    const timer = setTimeout(() => {
      void next(Math.min(wait * 2, LAST_RECHECK_MS));
    }, wait);
    timer.unref?.();
  };
  await next(delayMs);
}

function warnNotSettled(error: unknown): void {
  logMainProcessWarn(
    '[claude-terminal] Could not settle a chat an earlier app run left in its terminal:',
    error,
  );
}

function stopUnavailable(message: string, cause?: unknown): Error {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message: `${message} Press Stop again.`,
      retry: { kind: 'same_request', delayMs: 1_000 },
    },
    cause,
  );
}

const terminalMayStillRun = (cause?: unknown): Error =>
  stopUnavailable(
    "Couldn't confirm that this chat's Claude Code terminal has ended, so it may still be running.",
    cause,
  );

async function endTerminalOf(
  chat: ClaudeTerminalChatTarget,
  state: CoreTerminalClaudeRuntimeState,
  dependencies: Pick<
    ClaudeTerminalTurnRecoveryDependencies,
    | 'now'
    | 'drives'
    | 'hosts'
    | 'runsTurn'
    | 'daemonTerminals'
    | 'releaseTerminal'
  >,
): Promise<'gone' | 'ours'> {
  const { now, drives, hosts, runsTurn, daemonTerminals, releaseTerminal } =
    dependencies;
  if (await drives(chat, state.terminalId)) return 'ours';
  let listed: DaemonTerminalList;
  try {
    listed = await daemonTerminals();
  } catch (error) {
    throw terminalMayStillRun(error);
  }
  const { terminals, epoch } = listed;
  if ((await hosts(chat)) || (await runsTurn(chat))) return 'ours';
  if (state.terminalId === undefined) {
    if (noTerminalTwice(chat, terminals, now())) return 'gone';
    throw terminalMayStillRun();
  }
  const own = terminals.find(
    ({ terminalId }) => terminalId === state.terminalId,
  );
  if (own?.ours) return 'ours';
  if (own && (own.kind !== 'managed' || !mayBelongTo(chat, own)))
    throw terminalMayStillRun();
  let released: DaemonTerminalRelease;
  try {
    released = await releaseTerminal(state.terminalId, epoch);
  } catch (error) {
    throw terminalMayStillRun(error);
  }
  if (released === 'stopped' || (!own && released === 'untraced'))
    return 'gone';
  throw terminalMayStillRun();
}

async function readToStop(
  chat: ClaudeTerminalChatTarget,
  {
    readChat,
    runsTurn,
  }: Pick<ClaudeTerminalTurnRecoveryDependencies, 'readChat' | 'runsTurn'>,
): Promise<StoredTerminalChat | undefined> {
  const signal = AbortSignal.timeout(STOP_READ_MS);
  try {
    return await untilCallAborted(readChat(chat, signal), signal);
  } catch (error) {
    logMainProcessWarn(
      '[claude-terminal] Could not read a chat to stop its terminal turn:',
      error,
    );
    if (
      isRefusedForGood(error) ||
      errorPayload(error).kind === 'not_found' ||
      (await runsTurn(chat))
    )
      return undefined;
    throw stopUnavailable(
      "The background service didn't answer, so this chat wasn't stopped.",
      error,
    );
  }
}

export async function stopLostClaudeTerminalTurn(
  request: ClaudeTerminalChatTarget & {
    readonly expectedUserMessageId?: string;
  },
  dependencies: ClaudeTerminalTurnRecoveryDependencies = electronDependencies,
): Promise<boolean> {
  if (!usesDaemonClaudeTerminalChat()) return false;
  const pressedAt = dependencies.now();
  const { projectId, worktreeId, chatId, expectedUserMessageId } = request;
  const chat = { projectId, worktreeId, chatId };
  const key = chatKey(chat);
  stopsInProgress.set(key, (stopsInProgress.get(key) ?? 0) + 1);
  try {
    return await stopChat(chat, expectedUserMessageId, pressedAt, dependencies);
  } finally {
    const left = (stopsInProgress.get(key) ?? 1) - 1;
    if (left > 0) stopsInProgress.set(key, left);
    else stopsInProgress.delete(key);
  }
}

async function stopChat(
  chat: ClaudeTerminalChatTarget,
  expectedUserMessageId: string | undefined,
  pressedAt: number,
  dependencies: ClaudeTerminalTurnRecoveryDependencies,
): Promise<boolean> {
  const { hosts, runsTurn } = dependencies;
  if (await hosts(chat)) return false;
  const stored = await readToStop(chat, dependencies);
  const state = stored?.state;
  const openTurn = stored?.openTurn;
  if (!state?.sessionKey || !mayRun(state, openTurn)) return false;
  const sessionKey = isValidId(state.sessionKey) ? state.sessionKey : undefined;
  if (sessionKey === undefined && openTurn === undefined) return false;
  if (
    expectedUserMessageId !== undefined &&
    openTurn?.userMessageId !== expectedUserMessageId
  )
    return false;
  if (
    (openTurn !== undefined && openTurn.startedAt >= pressedAt) ||
    (state.startedAt !== undefined && state.startedAt >= pressedAt)
  )
    return false;
  if ((await hosts(chat)) || (await runsTurn(chat))) return false;
  if ((await endTerminalOf(chat, state, dependencies)) === 'ours') return false;
  if (await hosts(chat)) return false;
  const named =
    sessionKey === undefined ? openTurn?.userMessageId : expectedUserMessageId;
  let answer: ReportAnswer;
  try {
    answer = await reportLost(dependencies, chat, sessionKey ?? NO_SESSION, {
      turnStartedBefore: pressedAt,
      reason: 'stopped',
      ...(named !== undefined && { userMessageId: named }),
    });
  } catch (error) {
    if (
      errorPayload(error).kind !== 'failed_precondition' ||
      isRefusedForGood(error)
    )
      throw error;
    throw stopUnavailable(
      "The background service couldn't read this chat's worktree, so it wasn't stopped.",
      error,
    );
  }
  return answer === 'ended';
}

export interface OwedClaudeTerminalExit extends ClaudeTerminalChatTarget {
  readonly sessionKey: string;
  readonly terminalId?: string;
  readonly exitedAt: number;
}

const owedExits = new Set<string>();

export function oweClaudeTerminalExit(
  exit: OwedClaudeTerminalExit,
  failure: unknown,
  dependencies: ClaudeTerminalTurnRecoveryDependencies = electronDependencies,
  delayMs: number = FIRST_RECHECK_MS,
): void {
  const { projectId, worktreeId, chatId, sessionKey, terminalId, exitedAt } =
    exit;
  const key = JSON.stringify([projectId, worktreeId, chatId, sessionKey]);
  if (!isDaemonOutage(failure) || !isValidId(sessionKey) || owedExits.has(key))
    return;
  owedExits.add(key);
  const chat = { projectId, worktreeId, chatId };
  const lost = {
    turnStartedBefore: exitedAt,
    reason: 'lost',
  } as const;
  const attempt = async (): Promise<'done' | 'again'> => {
    if (!usesDaemonClaudeTerminalChat()) return 'done';
    if (stopInProgress(chat)) return 'again';
    if (
      terminalId !== undefined &&
      (await dependencies.drivesTerminal(terminalId))
    )
      return 'again';
    const listed = await dependencies.daemonTerminals();
    if (terminalId === undefined) {
      if (!noTerminalTwice(chat, listed.terminals, dependencies.now()))
        return 'again';
    } else if (
      (await storedTerminalFate(chat, terminalId, listed, dependencies)) !==
      'gone'
    )
      return 'again';
    await dependencies.flushTerminal(chat);
    const { state, openTurn } = await dependencies.readChat(chat);
    if (state?.sessionKey === sessionKey) {
      if (stopInProgress(chat) || (await dependencies.hosts(chat)))
        return 'again';
      const answer = await reportLost(dependencies, chat, sessionKey, lost);
      return answer === 'live' || answer === 'main' ? 'again' : 'done';
    }
    if (!openTurn || openTurn.startedAt >= exitedAt) return 'done';
    const { userMessageId } = openTurn;
    if (
      stopInProgress(chat) ||
      (await dependencies.mayRunTurn(chat, userMessageId))
    )
      return 'again';
    const answer = await reportLost(dependencies, chat, NO_SESSION, {
      ...lost,
      userMessageId,
    });
    if (answer === 'live' || answer === 'main') return 'again';
    if (answer !== 'newer') return 'done';
    return (await dependencies.readChat(chat)).openTurn?.userMessageId ===
      userMessageId
      ? 'again'
      : 'done';
  };
  const next = (wait: number): void => {
    const timer = setTimeout(() => {
      void attempt()
        .catch(async (error: unknown) => {
          if (
            await isFinalRefusal(error, { projectId, worktreeId }, dependencies)
          ) {
            warnNotSettled(error);
            return 'done' as const;
          }
          return 'again' as const;
        })
        .then((outcome) => {
          if (outcome === 'again') next(Math.min(wait * 2, LAST_RECHECK_MS));
          else owedExits.delete(key);
        });
    }, wait);
    timer.unref?.();
  };
  next(delayMs);
}

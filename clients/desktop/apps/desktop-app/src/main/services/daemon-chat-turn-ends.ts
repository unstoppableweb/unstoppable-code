import type { ChatTurnLaunchAttemptRecord } from '../lib/chat-turn-launch-attempts';
import {
  initialChatTurnState,
  serializeChatTurnState,
  type ChatTurnRecord,
} from '@canopy/agent-transcript/turn';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { ChatRuntimeState } from '@canopy/desktop-shared/types';
import {
  registerDaemonChatCommitStep,
  type DaemonChatCommitStep,
  type DaemonChatScope,
} from '../canopy-runtime/daemon-chat-commits';
import {
  readCommittedChatTurns,
  type CommittedChatTurns,
} from '../lib/committed-chat-scope';
import {
  sharedChatIndexReads,
  type SharedChatIndexReads,
} from '../lib/shared-chat-index-reads';
import { logMainProcessWarn } from '../lib/main-process-logging';
import type { ChatTurnStateCommit } from './chat-turn-state-handoff';
import { createDaemonChatScopeProjector } from './daemon-chat-scope-projector';
import { createDaemonChatStatusChanges } from './daemon-chat-status-changes';

type TurnStateListener = (commit: ChatTurnStateCommit) => void;

interface ScopeKey {
  readonly projectId: string;
  readonly worktreeId: string;
}

const turnListeners = new Set<TurnStateListener>();
const scopeListeners = new Map<string, Set<() => void>>();
const projectListeners = new Map<string, Set<(scope: ScopeKey) => void>>();
let followScope: ((scope: DaemonChatScope) => void) | null = null;

const keyOf = (projectId: string, worktreeId: string): string =>
  JSON.stringify([projectId, worktreeId]);

function callEach<T extends (...args: never[]) => void>(
  listeners: Iterable<T>,
  call: (listener: T) => void,
): void {
  for (const listener of Array.from(listeners))
    try {
      call(listener);
    } catch (error) {
      logMainProcessWarn(
        '[daemon-chat-turns] A turn end listener failed',
        error,
      );
    }
}

export function onDaemonChatTurnEnded(listener: TurnStateListener): () => void {
  turnListeners.add(listener);
  return (): void => {
    turnListeners.delete(listener);
  };
}

export function onDaemonChatScopeChanged(
  { projectId, worktreeId }: ScopeKey,
  listener: () => void,
): () => void {
  const key = keyOf(projectId, worktreeId);
  const listeners = scopeListeners.get(key) ?? new Set<() => void>();
  const own = (): void => listener();
  listeners.add(own);
  scopeListeners.set(key, listeners);
  followScope?.({ workspaceId: projectId, worktreeId });
  return (): void => {
    listeners.delete(own);
    if (listeners.size === 0 && scopeListeners.get(key) === listeners)
      scopeListeners.delete(key);
  };
}

export function onDaemonChatProjectChanged(
  projectId: string,
  listener: (scope: ScopeKey) => void,
): () => void {
  const listeners =
    projectListeners.get(projectId) ?? new Set<(scope: ScopeKey) => void>();
  const own = (scope: ScopeKey): void => listener(scope);
  listeners.add(own);
  projectListeners.set(projectId, listeners);
  return (): void => {
    listeners.delete(own);
    if (listeners.size === 0 && projectListeners.get(projectId) === listeners)
      projectListeners.delete(projectId);
  };
}

export interface DaemonChatTurnEndsOptions {
  readonly readScope?: (scope: ScopeKey) => Promise<CommittedChatTurns | null>;
  readonly isUnchanged?: SharedChatIndexReads['isUnchanged'];
  readonly minIntervalMs?: number;
  readonly quietIntervalMs?: number;
  readonly retryDelayMs?: (failures: number) => number;
  readonly warn?: (message: string, error: unknown) => void;
  readonly endReadDelaysMs?: readonly number[];
  readonly now?: () => number;
}

const MIN_INTERVAL_MS = 1_000;
const END_READ_DELAYS_MS = [100, 300, 1_000, 3_000, 10_000, 30_000];
const SEEN_SLACK = 1_024;

const RUNNING: readonly ChatRuntimeState['status'][] = [
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
];

interface FollowedScope {
  seen: Set<string> | null;
  attempts?: string;
  rereading?: boolean;
  endRead?: ReturnType<typeof setTimeout>;
  endReads: number;
  identity?: CommittedChatTurns['identity'];
}

function awaitsItsEnd(
  state: CommittedChatTurns,
  attempt: ChatTurnLaunchAttemptRecord,
): boolean {
  if (attempt.state !== 'accepted') return false;
  const runtime = state.runtimeByChatId[attempt.chatId];
  return !(
    runtime?.activeTurn?.userMessageId === attempt.messageId &&
    RUNNING.includes(runtime.status)
  );
}

function daemonTurnRecord(
  attempt: ChatTurnLaunchAttemptRecord,
  seenAt: number,
): ChatTurnRecord {
  const { outcome } = attempt;
  return {
    id: attempt.claim?.turnRunId ?? attempt.attemptRef,
    origin: 'user',
    userMessageId: attempt.messageId,
    startedAtMs: seenAt,
    endedAtMs: seenAt,
    pauses: [],
    ...(outcome === undefined || outcome === 'interrupted' ? {} : { outcome }),
  };
}

function turnEndedCommit(
  { workspaceId, worktreeId }: DaemonChatScope,
  chatId: string,
  lastEnded: ChatTurnRecord,
): ChatTurnStateCommit {
  return {
    scope: { projectId: workspaceId, worktreeId, chatId },
    state: {
      ...serializeChatTurnState(initialChatTurnState()),
      lastEnded,
      endedTurnIds: [lastEnded.id],
    },
    generation: 0,
    effects: [
      {
        type: 'turn.ended',
        turnId: lastEnded.id,
        outcome: lastEnded.outcome ?? 'failed',
      },
      { type: 'chat.idle' },
    ],
  };
}

export function createDaemonChatTurnEndsStep(
  options: DaemonChatTurnEndsOptions = {},
): {
  readonly step: DaemonChatCommitStep;
  readonly follow: (scope: DaemonChatScope) => void;
  readonly stop: () => void;
} {
  const now = options.now ?? Date.now;
  const endReadDelays = options.endReadDelaysMs ?? END_READ_DELAYS_MS;
  const isUnchanged = options.isUnchanged ?? sharedChatIndexReads.isUnchanged;
  const scopes = new Map<string, FollowedScope>();
  let stopped = false;

  const entryOf = ({
    workspaceId,
    worktreeId,
  }: DaemonChatScope): FollowedScope => {
    const key = keyOf(workspaceId, worktreeId);
    const entry = scopes.get(key) ?? { seen: null, endReads: 0 };
    scopes.set(key, entry);
    return entry;
  };

  const tellScope = ({ workspaceId, worktreeId }: DaemonChatScope): void => {
    const listeners = scopeListeners.get(keyOf(workspaceId, worktreeId));
    if (listeners) callEach(listeners, (listener) => listener());
    const inProject = projectListeners.get(workspaceId);
    if (inProject)
      callEach(inProject, (listener) =>
        listener({ projectId: workspaceId, worktreeId }),
      );
  };

  const readEndLater = (scope: DaemonChatScope, entry: FollowedScope): void => {
    const delay = endReadDelays[entry.endReads];
    if (delay === undefined || stopped) return;
    entry.endReads += 1;
    const timer = setTimeout(() => void readEnd(scope, entry, timer), delay);
    entry.endRead = timer;
    timer.unref?.();
  };

  const readEnd = async (
    scope: DaemonChatScope,
    entry: FollowedScope,
    timer: FollowedScope['endRead'],
  ): Promise<void> => {
    const { identity } = entry;
    const unchanged =
      identity !== undefined &&
      (await isUnchanged(
        { projectId: scope.workspaceId, worktreeId: scope.worktreeId },
        identity,
      ));
    if (stopped || entry.endRead !== timer) return;
    entry.endRead = undefined;
    if (unchanged) return readEndLater(scope, entry);
    entry.rereading = true;
    await projector.project(scope);
  };

  const project = (scope: DaemonChatScope, state: CommittedChatTurns): void => {
    const entry = entryOf(scope);
    const first = entry.seen === null;
    const seen = entry.seen ?? new Set<string>();
    const ended: Array<{ chatId: string; record: ChatTurnRecord }> = [];
    const recorded: string[] = [];
    const isNew = (id: string): boolean => {
      recorded.push(id);
      if (seen.has(id)) return false;
      seen.add(id);
      return !first;
    };
    for (const attempt of state.launchAttempts)
      if (
        attempt.state === 'ended' &&
        isNew(`run:${attempt.attemptRef}`) &&
        attempt.outcome !== 'interrupted'
      )
        ended.push({
          chatId: attempt.chatId,
          record: daemonTurnRecord(attempt, now()),
        });
    for (const { id: chatId } of state.tabsFile.tabs) {
      const turn = state.runtimeByChatId[chatId]?.turn;
      if (turn?.phase !== 'idle' || turn.lastEnded === undefined) continue;
      const record = turn.lastEnded;
      if (
        isNew(`turn:${record.id}`) &&
        record.terminalReason !== 'restart' &&
        !state.launchAttempts.some(
          (attempt) =>
            attempt.chatId === chatId &&
            attempt.messageId === record.userMessageId,
        )
      )
        ended.push({ chatId, record });
    }
    entry.seen =
      seen.size > recorded.length + SEEN_SLACK ? new Set(recorded) : seen;

    const attempts = state.launchAttempts
      .map(({ attemptRef, state: at }) => `${attemptRef}:${at}`)
      .join('\n');
    const changed = attempts !== entry.attempts;
    entry.attempts = attempts;
    const rereading = entry.rereading === true;
    entry.rereading = false;

    if (entry.endRead) clearTimeout(entry.endRead);
    entry.endRead = undefined;
    entry.identity = state.identity;
    if (state.launchAttempts.some((attempt) => awaitsItsEnd(state, attempt)))
      readEndLater(scope, entry);

    if (isBotProjectId(scope.workspaceId))
      for (const { chatId, record } of ended)
        callEach(turnListeners, (listener) =>
          listener(turnEndedCommit(scope, chatId, record)),
        );
    if (changed || !rereading) tellScope(scope);
  };

  const projector = createDaemonChatScopeProjector<CommittedChatTurns>({
    projections: [{ name: 'turn ends', project }],
    readScope:
      options.readScope ??
      ((scope): ReturnType<typeof readCommittedChatTurns> =>
        readCommittedChatTurns(scope, sharedChatIndexReads.read)),
    minIntervalMs: options.minIntervalMs ?? MIN_INTERVAL_MS,
    ...(options.quietIntervalMs === undefined
      ? {}
      : { quietIntervalMs: options.quietIntervalMs }),
    ...(options.retryDelayMs ? { retryDelayMs: options.retryDelayMs } : {}),
    ...(options.warn ? { warn: options.warn } : {}),
  });

  const isFollowed = ({ workspaceId, worktreeId }: DaemonChatScope): boolean =>
    isBotProjectId(workspaceId) ||
    projectListeners.has(workspaceId) ||
    scopeListeners.has(keyOf(workspaceId, worktreeId));

  const read = (scope: DaemonChatScope): Promise<void> => {
    entryOf(scope).endReads = 0;
    return projector.project(scope);
  };
  const changes = createDaemonChatStatusChanges();

  return {
    step: {
      name: 'turn ends',
      onCommit: (commit): void => {
        if (!isFollowed(commit)) return;
        const change = changes.weigh(commit);
        if (change === 'unchanged') return;
        if (change === 'unclear') return projector.mayHaveChanged(commit);
        entryOf(commit).endReads = 0;
        projector.changed(commit);
      },
      onCatchUp: async (scope): Promise<void> => {
        changes.forget(scope);
        if (isFollowed(scope)) await read(scope);
      },
    },
    follow: (scope): void => {
      changes.forget(scope);
      void read(scope);
    },
    stop: (): void => {
      stopped = true;
      projector.stop();
      for (const entry of Array.from(scopes.values()))
        if (entry.endRead) clearTimeout(entry.endRead);
    },
  };
}

export function registerDaemonChatTurnEnds(
  options: DaemonChatTurnEndsOptions = {},
  register: (
    step: DaemonChatCommitStep,
  ) => () => void = registerDaemonChatCommitStep,
): () => void {
  const { step, follow, stop } = createDaemonChatTurnEndsStep(options);
  const remove = register(step);
  followScope = follow;
  return (): void => {
    if (followScope === follow) followScope = null;
    remove();
    stop();
  };
}

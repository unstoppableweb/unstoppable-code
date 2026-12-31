import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { isCustomBotProject } from '@canopy/protocol/chat-targets';
import {
  assertChatStorageHoldsNoLinks,
  readChatScopeCommittedAt,
} from '../lib/chat-scope-commit-time';
import { canonicalDaemonRoutedChatScope } from '../lib/cowork-migration-map';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  listDaemonChatScopes,
  registerDaemonChatCommitStep,
  type DaemonChatScope,
} from './daemon-chat-commits';
import {
  daemonHostsChatTurns,
  readDaemonChatQueue,
  readDaemonChatRunningWork,
} from './daemon-chat-live-turns-route';
import {
  daemonBackgroundWorkChatIds,
  type DaemonChatQueueRead,
  type DaemonChatRunningWork,
} from './live-turns-route-session';
import { daemonChatQueueSnapshotScope } from './daemon-chat-cowork-scope';
import { daemonChatRefusal, refusalCanPass } from './daemon-chat-refusal';
import { createChatScopeRoute } from './daemon-chat-scope-route';
import { peekDesktopCanopyRuntime } from './desktop-runtime-access';
import {
  daemonChatRouteSession,
  typedChatDaemonError,
} from './daemon-chat-session';

export interface ChatWorkScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface DaemonChatWork {
  readonly runningChatIds: readonly string[];
  readonly queuedChatIds: readonly string[];
  readonly backgroundWorkChatIds: readonly string[];
}

export interface SavedHookChat extends ChatWorkScope {
  readonly operationId: string;
}

export interface DaemonChatArchiveWork extends DaemonChatWork {
  readonly keptChatIds?: readonly string[];
}

export class DaemonChatWorkUnavailableError extends Error {
  readonly failure: unknown;
  readonly lasting: boolean;
  readonly stillRunning?: Promise<void>;
  constructor(failure: unknown, stillRunning?: Promise<void>) {
    super('The background service could not report its running chats.');
    this.name = 'DaemonChatWorkUnavailableError';
    this.failure = failure;
    this.stillRunning = stillRunning;
    const refusal = daemonChatRefusal(failure);
    this.lasting = refusal !== undefined && !refusalCanPass(refusal);
  }
}

export interface DaemonChatWorkSource {
  readonly hostsChats: () => boolean;
  readonly runningWork: (
    scope: ChatWorkScope,
  ) => Promise<DaemonChatRunningWork | null>;
  readonly queuedChats: (
    scope: ChatWorkScope,
  ) => Promise<readonly string[] | null>;
  readonly runnableQueuedChats: (
    scope: ChatWorkScope,
  ) => Promise<readonly string[] | null>;
  readonly startingTurns: (
    scope: ChatWorkScope,
  ) => Promise<DaemonStartingTurns | null>;
  readonly waitingRetries: (
    scope: ChatWorkScope,
  ) => Promise<readonly string[] | null>;
  readonly savedHookChats: () => Promise<readonly SavedHookChat[]>;
  readonly keptWork: (
    scope: ChatWorkScope,
  ) => Promise<readonly string[] | null>;
  readonly listScopes: () => Promise<readonly DaemonChatScope[]>;
  readonly committedAt: (scope: ChatWorkScope) => Promise<number | null>;
  readonly assertRemovable: (scope: ChatWorkScope) => Promise<void>;
  readonly routesToDaemon: (scope: ChatWorkScope) => boolean;
  readonly now: () => number;
}

function chatsQueued(
  { snapshots, unreadChatIds }: DaemonChatQueueRead,
  counts: (snapshot: DaemonChatQueueRead['snapshots'][number]) => boolean,
): string[] {
  return [
    ...snapshots.filter(counts).map(({ chatId }) => chatId),
    ...unreadChatIds,
  ];
}

const electronSource: DaemonChatWorkSource = {
  hostsChats: daemonHostsChatTurns,
  runningWork: (scope) => readDaemonChatRunningWork(scope),
  queuedChats: async (scope) => {
    const read = await readDaemonChatQueue(scope);
    return read && chatsQueued(read, ({ queue }) => queue.length > 0);
  },
  runnableQueuedChats: async (scope) => {
    const read = await readDaemonChatQueue(scope);
    return read && chatsQueued(read, ({ queue }) => queue.some(runsByItself));
  },
  startingTurns: (scope) => readDaemonStartingTurns(scope),
  waitingRetries: (scope) => readDaemonWaitingRetries(scope),
  savedHookChats: async () => {
    const runtime = peekDesktopCanopyRuntime();
    if (!runtime) throw new Error('The desktop runtime is not ready.');
    return runtime.listOpenHookChats();
  },
  keptWork: (scope) => readDaemonKeptWork(scope),
  listScopes: () => listDaemonChatScopes({ complete: true }),
  committedAt: (scope) => readChatScopeCommittedAt(scope),
  assertRemovable: (scope) => assertChatStorageHoldsNoLinks(scope),
  routesToDaemon: (scope) => createChatScopeRoute().isDaemon(scope),
  now: Date.now,
};
let source = electronSource;

const ANSWER_DEADLINE_MS = 15_000;

async function answered<T>(read: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let late = false;
  try {
    return await Promise.race([
      read,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          late = true;
          reject(new Error('The background service answered too late.'));
        }, ANSWER_DEADLINE_MS);
        timer.unref?.();
      }),
    ]);
  } catch (error) {
    throw new DaemonChatWorkUnavailableError(
      error,
      late ? Promise.allSettled([read]).then(() => undefined) : undefined,
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function readDaemonChatWork(
  scope: ChatWorkScope,
): Promise<DaemonChatWork | null> {
  const queuedChatIds = await answered(source.queuedChats(scope));
  const running = await answered(source.runningWork(scope));
  if (queuedChatIds === null || running === null) return null;
  return { ...running, queuedChatIds };
}

export async function readDaemonChatArchiveWork(
  scope: ChatWorkScope,
): Promise<DaemonChatArchiveWork | null> {
  const work = await readDaemonChatWork(scope);
  if (work === null) return null;
  const keptChatIds = await answered(source.keptWork(scope));
  return keptChatIds === null ? null : { ...work, keptChatIds };
}

export async function hasDaemonChatWork(
  scope: ChatWorkScope,
): Promise<boolean> {
  try {
    const work = await readDaemonChatWork(scope);
    if (work === null) return false;
    if (
      work.runningChatIds.length +
        work.queuedChatIds.length +
        work.backgroundWorkChatIds.length >
      0
    )
      return true;
    const retrying = await answered(source.waitingRetries(scope));
    return retrying !== null && retrying.length > 0;
  } catch (error) {
    if (
      error instanceof DaemonChatWorkUnavailableError &&
      neverServesScope(error) &&
      !routesToDaemon(scope)
    )
      return false;
    throw error;
  }
}

export async function readDaemonWaitingRetries(
  scope: ChatWorkScope,
): Promise<readonly string[] | null> {
  if (!daemonHostsChatTurns()) return null;
  try {
    const client = await daemonChatRouteSession(
      {},
      'electron-main:chat-busy-checks',
      true,
    );
    const { entries } = await client.query(
      'core.chat.transientRetry.snapshot.get',
      {
        scope: canonicalDaemonRoutedChatScope({
          workspaceId: scope.projectId,
          worktreeId: scope.worktreeId,
        }),
      },
    );
    return entries.flatMap(({ chatId, state }) =>
      state.active && state.nextRetryAt !== null ? [chatId] : [],
    );
  } catch (error) {
    throw typedChatDaemonError(error);
  }
}

class SavedHookChatsUnreadError extends Error {
  constructor(readonly failure: unknown) {
    super('The saved hook chats could not be read.');
    this.name = 'SavedHookChatsUnreadError';
  }
}

export function daemonHostsChatWork(): boolean {
  return source.hostsChats();
}

export function readSavedHookChats(): Promise<readonly SavedHookChat[]> {
  return answered(
    source.savedHookChats().catch((error: unknown) => {
      throw new SavedHookChatsUnreadError(error);
    }),
  );
}

export interface DaemonStartingTurns extends DaemonChatRunningWork {
  readonly launchingChatIds: readonly string[];
  readonly anyChatLaunching: boolean;
}

function runsByItself(row: {
  readonly editLocked?: boolean;
  readonly waitingReason?: string;
  readonly retryBlockedReason?: string;
}): boolean {
  return (
    row.editLocked !== true &&
    row.waitingReason !== 'remote_held' &&
    row.waitingReason !== 'voice_approval' &&
    row.waitingReason !== 'approval_unavailable' &&
    row.waitingReason !== 'model_needed' &&
    row.waitingReason !== 'plan_mode' &&
    row.waitingReason !== 'billing_check' &&
    row.retryBlockedReason === undefined
  );
}

export async function readDaemonStartingTurns(
  scope: ChatWorkScope,
): Promise<DaemonStartingTurns | null> {
  if (!daemonHostsChatTurns()) return null;
  try {
    const client = await daemonChatRouteSession(
      {},
      'electron-main:chat-busy-checks',
      true,
    );
    const { sent, answer } = daemonChatQueueSnapshotScope({
      scope: { workspaceId: scope.projectId, worktreeId: scope.worktreeId },
      runningTurnsOnly: true,
      launchingTurns: true,
      backgroundWork: true,
    });
    const result = answer(
      await client.query('core.chat.queue.snapshot.get', sent),
    );
    const launching = result.launchingTurns ?? [];
    return {
      runningChatIds: (result.runningTurns ?? []).map(({ chatId }) => chatId),
      backgroundWorkChatIds: daemonBackgroundWorkChatIds(result),
      launchingChatIds: launching.flatMap(({ chatId }) =>
        chatId === undefined ? [] : [chatId],
      ),
      anyChatLaunching: launching.some(({ chatId }) => chatId === undefined),
    };
  } catch (error) {
    throw typedChatDaemonError(error);
  }
}

async function readDaemonKeptWork(
  scope: ChatWorkScope,
): Promise<readonly string[] | null> {
  if (!daemonHostsChatTurns()) return null;
  try {
    const client = await daemonChatRouteSession(
      {},
      'electron-main:chat-busy-checks',
      true,
    );
    const { sent, answer } = daemonChatQueueSnapshotScope({
      scope: { workspaceId: scope.projectId, worktreeId: scope.worktreeId },
      runningTurnsOnly: true,
      keptWork: true,
    });
    try {
      const result = answer(
        await client.query('core.chat.queue.snapshot.get', sent),
      );
      return (result.keptWork ?? []).map(({ chatId }) => chatId);
    } catch (error) {
      if (daemonChatRefusal(error)?.kind !== 'invalid_argument') throw error;
      const { activeChatIds } = await client.query(
        'core.chat.sessions.active.list',
        { scope: sent.scope },
      );
      if (!Array.isArray(activeChatIds)) throw error;
      return activeChatIds;
    }
  } catch (error) {
    throw typedChatDaemonError(error);
  }
}

export interface DaemonChatActivity extends DaemonStartingTurns {
  readonly runnableQueuedChatIds: readonly string[];
}

export async function readDaemonChatActivity(
  scope: ChatWorkScope,
): Promise<DaemonChatActivity | null> {
  const runnableQueuedChatIds = await answered(
    source.runnableQueuedChats(scope),
  );
  const turns = await answered(source.startingTurns(scope));
  if (runnableQueuedChatIds === null || turns === null) return null;
  return { ...turns, runnableQueuedChatIds };
}

async function readServedDaemonChatActivity(
  scope: ChatWorkScope,
): Promise<DaemonChatActivity | null> {
  try {
    return await readDaemonChatActivity(scope);
  } catch (error) {
    if (
      error instanceof DaemonChatWorkUnavailableError &&
      neverServesScope(error) &&
      !routesToDaemon(scope)
    )
      return null;
    throw error;
  }
}

function activityHolds(activity: DaemonChatActivity, chatId?: string): boolean {
  if (chatId === undefined)
    return (
      activity.anyChatLaunching ||
      activity.runningChatIds.length +
        activity.launchingChatIds.length +
        activity.runnableQueuedChatIds.length >
        0
    );
  return (
    activity.anyChatLaunching ||
    activity.runningChatIds.includes(chatId) ||
    activity.launchingChatIds.includes(chatId) ||
    activity.runnableQueuedChatIds.includes(chatId)
  );
}

function commandHolds(activity: DaemonChatActivity, chatId?: string): boolean {
  return chatId === undefined
    ? activity.backgroundWorkChatIds.length > 0
    : activity.backgroundWorkChatIds.includes(chatId);
}

export async function hasDaemonChatActivity(
  scope: ChatWorkScope,
): Promise<boolean> {
  const activity = await readServedDaemonChatActivity(scope);
  return activity !== null && activityHolds(activity);
}

export interface ChatWorkTarget extends ChatWorkScope {
  readonly chatId: string;
}

export async function readDaemonBusyChats(
  targets: readonly ChatWorkTarget[],
): Promise<(chat: ChatWorkTarget) => boolean> {
  if (!source.hostsChats()) return () => false;
  const scopes = new Map<string, ChatWorkScope>();
  for (const { projectId, worktreeId } of targets)
    scopes.set(keyOf({ projectId, worktreeId }), { projectId, worktreeId });
  const answers = new Map<string, DaemonChatActivity | null | 'unknown'>();
  await Promise.all(
    Array.from(scopes, async ([key, scope]) => {
      answers.set(
        key,
        await readServedDaemonChatActivity(scope).catch(
          (): 'unknown' => 'unknown',
        ),
      );
    }),
  );
  return ({ projectId, worktreeId, chatId }) => {
    const activity = answers.get(keyOf({ projectId, worktreeId }));
    if (activity === undefined || activity === 'unknown') return true;
    return (
      activity !== null &&
      (activityHolds(activity, chatId) || commandHolds(activity, chatId))
    );
  };
}

export type DaemonSplitChatBlocker = 'working' | 'unknown';

export async function daemonSplitChatBlocker(
  scope: ChatWorkScope,
): Promise<DaemonSplitChatBlocker | undefined> {
  if (!source.hostsChats()) return undefined;
  try {
    const activity = await readServedDaemonChatActivity(scope);
    return activity !== null &&
      (activityHolds(activity) || commandHolds(activity))
      ? 'working'
      : undefined;
  } catch (error) {
    if (!(error instanceof DaemonChatWorkUnavailableError)) throw error;
    logMainProcessWarn(
      'A Split PR did not start: the background service could not say whether a chat works in the worktree.',
      error.failure,
    );
    return 'unknown';
  }
}

function routesToDaemon(scope: ChatWorkScope): boolean {
  try {
    return source.routesToDaemon(scope);
  } catch {
    return true;
  }
}

const RECENT_COMMIT_MS = 30_000;

const loggedUnreadable = new Set<string>();
const loggedUnremovable = new Set<string>();

export async function readChatCommitTime(
  scope: ChatWorkScope,
): Promise<number | null> {
  const key = keyOf(scope);
  try {
    const committedAt = await source.committedAt(scope);
    loggedUnreadable.delete(key);
    return committedAt;
  } catch (error) {
    if (!loggedUnreadable.has(key)) {
      loggedUnreadable.add(key);
      logMainProcessWarn(
        `Auto Delete waits: the time of the last chat commit could not be read in ${key}`,
        error,
      );
    }
    throw error;
  }
}

export async function chatCommitHold(
  scope: ChatWorkScope,
): Promise<'recent chat change' | 'unreadable chat history' | undefined> {
  if (!source.hostsChats()) return undefined;
  try {
    const committedAt = await readChatCommitTime(scope);
    return committedAt !== null && source.now() - committedAt < RECENT_COMMIT_MS
      ? 'recent chat change'
      : undefined;
  } catch {
    return 'unreadable chat history';
  }
}

export async function chatStorageHold(
  scope: ChatWorkScope,
): Promise<'unreadable chat' | undefined> {
  if (!source.hostsChats()) return undefined;
  const key = keyOf(scope);
  try {
    await source.assertRemovable(scope);
    loggedUnremovable.delete(key);
    return undefined;
  } catch (error) {
    if (!loggedUnremovable.has(key)) {
      loggedUnremovable.add(key);
      logMainProcessWarn(
        `Auto Delete waits: the chat storage holds a link or could not be checked in ${key}`,
        error,
      );
    }
    return 'unreadable chat';
  }
}

const SCOPE_READS = 8;

const seenScopes = new Map<string, ChatWorkScope>();
const idleSince = new Map<string, number>();
const keyOf = ({ projectId, worktreeId }: ChatWorkScope): string =>
  JSON.stringify([projectId, worktreeId]);

registerDaemonChatCommitStep({
  name: 'live chat work',
  onCommit: ({ workspaceId, worktreeId }) => {
    const scope = { projectId: workspaceId, worktreeId };
    seenScopes.set(keyOf(scope), scope);
  },
});

const UNSERVED_SCOPE_REASONS: ReadonlySet<unknown> = new Set([
  'bot_scope_unserved',
  'bot_storage_unavailable',
  'code_review_scope_unserved',
  'cowork_scope_unserved',
  'plan_explore_scope_unserved',
  'standalone_alias_uncanonical',
  'workspace_manifest_unreadable',
  'workspace_scope_unverified',
]);

function scopeRefusal({ failure }: DaemonChatWorkUnavailableError): unknown {
  if (!(failure instanceof CanopyOperationError)) return undefined;
  const { kind, details } = failure.payload;
  if (kind === 'not_found') return kind;
  return kind === 'capability_unavailable' &&
    typeof details === 'object' &&
    details !== null &&
    'reason' in details &&
    UNSERVED_SCOPE_REASONS.has(details.reason)
    ? details.reason
    : undefined;
}

function refusesScope(error: DaemonChatWorkUnavailableError): boolean {
  return scopeRefusal(error) !== undefined;
}

function neverServesScope(error: DaemonChatWorkUnavailableError): boolean {
  const reason = scopeRefusal(error);
  return (
    reason !== undefined &&
    reason !== 'not_found' &&
    reason !== 'bot_storage_unavailable' &&
    reason !== 'workspace_manifest_unreadable'
  );
}

async function scopeRunsTurn(
  scope: ChatWorkScope,
  recentCounts: boolean,
): Promise<boolean> {
  const key = keyOf(scope);
  let committedAt: number | null | undefined;
  try {
    committedAt = await source.committedAt(scope);
  } catch {}
  if (committedAt === null) return false;
  if (committedAt !== undefined) {
    if (recentCounts && source.now() - committedAt < RECENT_COMMIT_MS)
      return true;
    if (idleSince.get(key) === committedAt) return false;
  }
  let running: DaemonChatRunningWork | null;
  try {
    running = await answered(source.runningWork(scope));
  } catch (error) {
    if (!(error instanceof DaemonChatWorkUnavailableError)) throw error;
    if (!refusesScope(error)) throw error;
    running = null;
  }
  if (
    running !== null &&
    running.runningChatIds.length + running.backgroundWorkChatIds.length > 0
  )
    return true;
  if (committedAt !== undefined) idleSince.set(key, committedAt);
  return false;
}

async function listBotChats(
  projects: readonly string[],
): Promise<ChatWorkScope[]> {
  const { listWorkEntryRowsOnDaemon } =
    await import('./daemon-work-entry-route');
  const chats = await Promise.all(
    projects.map(async (projectId) => {
      const listed = await listWorkEntryRowsOnDaemon(projectId);
      if (listed === null)
        throw new Error("A custom Bot's chats could not be listed.");
      return listed.entries.map(({ id }) => ({ projectId, worktreeId: id }));
    }),
  );
  return chats.flat();
}

export async function hasAnyDaemonChatTurn(
  recentCounts = true,
): Promise<boolean> {
  if (!source.hostsChats()) return false;
  const listed = await answered(source.listScopes());
  const scopes = new Map(seenScopes);
  const bots = new Set<string>();
  for (const { workspaceId, worktreeId } of listed) {
    const scope = { projectId: workspaceId, worktreeId };
    scopes.set(keyOf(scope), scope);
    if (isCustomBotProject(workspaceId)) bots.add(workspaceId);
  }
  if (await anyScopeRunsTurn(Array.from(scopes.values()), recentCounts))
    return true;
  if (bots.size === 0) return false;
  const chats = await answered(listBotChats([...bots]));
  return anyScopeRunsTurn(
    chats.filter((scope) => !scopes.has(keyOf(scope))),
    recentCounts,
  );
}

export async function hasDaemonChatTurnInProject(
  projectId: string,
): Promise<boolean> {
  if (!source.hostsChats()) return false;
  const scopes = new Map(
    Array.from(seenScopes).filter(([, scope]) => scope.projectId === projectId),
  );
  for (const { workspaceId, worktreeId } of await answered(
    source.listScopes(),
  )) {
    const scope = { projectId: workspaceId, worktreeId };
    if (workspaceId === projectId) scopes.set(keyOf(scope), scope);
  }
  return anyScopeRunsTurn(Array.from(scopes.values()), true);
}

async function anyScopeRunsTurn(
  waiting: ChatWorkScope[],
  recentCounts: boolean,
): Promise<boolean> {
  let found = false;
  const readNext = async (): Promise<void> => {
    for (
      let scope = waiting.pop();
      scope !== undefined && !found;
      scope = waiting.pop()
    )
      if (await scopeRunsTurn(scope, recentCounts)) found = true;
  };
  await Promise.all(Array.from({ length: SCOPE_READS }, readNext));
  return found;
}

export function setDaemonChatWorkSourceForTests(
  replacement?: Partial<DaemonChatWorkSource>,
): void {
  source = replacement ? { ...electronSource, ...replacement } : electronSource;
  seenScopes.clear();
  idleSince.clear();
  loggedUnreadable.clear();
  loggedUnremovable.clear();
}

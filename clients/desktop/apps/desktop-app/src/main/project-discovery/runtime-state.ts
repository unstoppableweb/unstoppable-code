import type {
  ChatInterfaceMode,
  ChatRuntimeState,
  ChatStateSnapshot,
  ClaudeTerminalTurnState,
} from '@canopy/desktop-shared/types';
import type { RuntimeState } from '@canopy/desktop-shared/lib/project-discovery';
import type {
  CanopyCallerDescriptor,
  CanopyQueryResult,
  CoreChatRuntimeEvidence,
  CoreChatWatcherInputs,
} from '@canopy/protocol/canopy-core';
import {
  chatQueuedInputs,
  chatWatcherInputs,
  projectChatRuntimeEvidence,
} from '@canopy/core-runtime/node/chat/state/services/chat-event-projection';
import { selectAgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import {
  daemonChatScopeDecided,
  daemonServesChatScope,
  ownerDecisionScope,
} from '../canopy-runtime/daemon-chat-scope-route';
import { readChatTabsFile } from '../lib/chat-tabs-reader';
import {
  desktopChatReader,
  readChatSnapshot,
} from '../lib/chat-snapshot-reader';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import { claudeTerminalTurnStates } from '../lib/terminal-driven-chat';
import { DiscoveryError } from './errors';
import { readCommittedTaskSnapshot, readTaskSnapshot } from './sources';

/**
 * Live managed-terminal turn states for snapshots read here. A terminal turn
 * never reports to the host runtime record, so the record alone can say a
 * chat is done while its terminal is still running.
 */
const terminalTurnStateBySnapshot = new WeakMap<
  ChatStateSnapshot,
  (chatId: string) => ClaudeTerminalTurnState | undefined
>();

export type ProjectedRuntimeEvidence = {
  runtimeState: RuntimeState;
  runtimeObservedAt: string;
  queuedMessageCount: number;
  canSteerQueuedMessage: boolean;
  lastActivityAt?: string;
};

/**
 * Project only canonical runtime facts. The chat-state service may synthesize
 * a bare idle record when no runtime has ever been persisted; that record is
 * not evidence that the runtime was observed idle.
 */
export function runtimeStateFromEvidence(
  runtime: ChatRuntimeState | undefined,
): RuntimeState {
  return runtime ? runtimeStateFromSummary(summaryOf(runtime)) : 'unknown';
}

/**
 * CAN-10126: a chat's runtime as the core snapshot summarizes it. The legacy
 * runtime reduces to it through the same evidence projection the hosts use.
 */
type RuntimeSummary = {
  status: ChatRuntimeState['status'];
  lastActivityAt?: number;
  evidence: CoreChatRuntimeEvidence;
};

function summaryOf(runtime: ChatRuntimeState): RuntimeSummary {
  return {
    status: runtime.status,
    ...(runtime.lastActivityAt === undefined
      ? {}
      : { lastActivityAt: runtime.lastActivityAt }),
    evidence: projectChatRuntimeEvidence(runtime),
  };
}

/** The one row mapping from a runtime summary to its published state. */
function runtimeStateFromSummary(runtime: RuntimeSummary): RuntimeState {
  const { evidence } = runtime;
  switch (runtime.status) {
    case 'idle':
      return hasFiniteActivity(runtime.lastActivityAt) ||
        evidence.hasActiveTurn ||
        evidence.hasError
        ? 'idle'
        : 'unknown';
    case 'queued':
      return 'queued';
    case 'starting':
    case 'streaming':
    case 'completing':
      return 'running';
    case 'interrupted':
      return 'interrupted';
    case 'failed':
      return evidence.interrupted ? 'interrupted' : 'error';
    case 'awaiting_input':
      return evidence.interrupted ? 'interrupted' : 'unknown';
    case 'completed':
      return 'idle';
    case 'cancelled':
      return evidence.interrupted ? 'interrupted' : 'idle';
  }
}

export function projectRuntimeEvidence(
  snapshot: ChatStateSnapshot,
  chatId: string,
): ProjectedRuntimeEvidence {
  const runtime = snapshot.runtimeByChatId[chatId];
  return chatRuntimeEvidence(
    runtime ? summaryOf(runtime) : undefined,
    terminalTurnStateBySnapshot.get(snapshot)?.(chatId),
    snapshot.queue
      .filter((event) => event.chatId === chatId)
      .reduce((count, event) => count + event.queue.length, 0),
  );
}

/**
 * One chat's row runtime facts, from either read: a live managed-terminal
 * turn is running, and queued messages over an idle or unknown chat make it
 * queued.
 */
function chatRuntimeEvidence(
  runtime: RuntimeSummary | undefined,
  terminalTurnState: ClaudeTerminalTurnState | undefined,
  queuedMessageCount: number,
): ProjectedRuntimeEvidence {
  const observedState =
    terminalTurnState === 'starting' ||
    terminalTurnState === 'running' ||
    terminalTurnState === 'cleaning_up'
      ? 'running'
      : runtime
        ? runtimeStateFromSummary(runtime)
        : 'unknown';
  const runtimeState =
    queuedMessageCount > 0 &&
    (observedState === 'unknown' || observedState === 'idle')
      ? 'queued'
      : observedState;
  const activityAt = validActivityAt(runtime?.lastActivityAt);
  return {
    runtimeState,
    runtimeObservedAt: new Date().toISOString(),
    queuedMessageCount,
    canSteerQueuedMessage: runtime?.evidence.canSteer === true,
    ...(activityAt ? { lastActivityAt: activityAt } : {}),
  };
}

/** Reject incomplete or mis-scoped snapshots instead of projecting them empty. */
export async function readTaskRuntimeSnapshot(
  projectId: string,
  taskId: string,
): Promise<ChatStateSnapshot> {
  const snapshot = await readTaskSnapshot(projectId, taskId);
  if (
    snapshot.projectId !== projectId ||
    snapshot.worktreeId !== taskId ||
    snapshot.recoveryError !== undefined
  ) {
    throw new DiscoveryError(
      'execution_failed',
      'Chat state could not be read.',
    );
  }
  const turnState = await claudeTerminalTurnStates();
  terminalTurnStateBySnapshot.set(snapshot, (chatId) =>
    turnState({ projectId: snapshot.projectId, worktreeId: taskId, chatId }),
  );
  return snapshot;
}

function hasFiniteActivity(timestamp: number | undefined): boolean {
  return timestamp !== undefined && Number.isFinite(timestamp);
}

function validActivityAt(timestamp: number | undefined): string | undefined {
  if (timestamp !== undefined && hasFiniteActivity(timestamp)) {
    const date = new Date(timestamp);
    if (!Number.isNaN(date.valueOf())) return date.toISOString();
  }
  return undefined;
}

/** Whether a chat is working, has settled, or gives no evidence either way. */
export type ChatActivity = 'active' | 'settled' | 'unknown';

/**
 * One chat's run state from the core runtime summary: the single mapping both
 * the Bot work-limit count and the task listings project.
 */
type ChatRunState =
  | 'running'
  | 'queued'
  | 'awaiting_input'
  | 'settled'
  | 'unknown';

type CoreChatSnapshot = CanopyQueryResult<'core.chat.snapshot.get'>;
type CoreChatStatus = CoreChatSnapshot['runtimeByChatId'][string]['status'];
type CoreChatTab = CoreChatSnapshot['tabs']['items'][number];

const BOT_WORK_LIMIT_READER = desktopChatReader('bot-work-limit');
const TASK_LISTING_READER = desktopChatReader('project-discovery');

/** CAN-10115: how long one chat-state read in a task listing may take. */
export const TASK_CHAT_READ_DEADLINE_MS = 30_000;

/**
 * CAN-10110: each chat tab's activity in a task, for the Bot work-limit
 * count. Read through {@link readTaskChats}.
 */
export async function readTaskChatActivity(
  projectId: string,
  taskId: string,
): Promise<ChatActivity[]> {
  const states = await readTaskChats(projectId, taskId, BOT_WORK_LIMIT_READER);
  return states.map(activity);
}

/** A task row's chat facts in `projects.list_tasks` and `bots.list_tasks`. */
export type TaskRunningChats = {
  chatCount: number;
  hasRunningChats: boolean | null;
};

/**
 * CAN-10115: each task's chat count and running state, in the order given,
 * read one task after another through {@link readTaskChats}. Each read has its own deadline, and
 * the first read that fails or runs out of time ends the listing, so no
 * further reads start. Every failure is the same unreadable error.
 */
export async function readTasksRunningChats(
  projectId: string,
  taskIds: readonly string[],
): Promise<TaskRunningChats[]> {
  const states = await readEachTask(taskIds, (taskId) =>
    readTaskChats(projectId, taskId, TASK_LISTING_READER),
  );
  return states.map((chats) => ({
    chatCount: chats.length,
    hasRunningChats: anyRunning(chats),
  }));
}

/** CAN-10126: one chat tab of a task and its row runtime facts. */
export type TaskChatRowSource = {
  tab: CoreChatTab & {
    facts: NonNullable<CoreChatTab['facts']>;
    settings: NonNullable<CoreChatTab['settings']>;
    storedTitle: string;
  };
  runtime: ProjectedRuntimeEvidence;
};

/**
 * CAN-10126: each task's chat tabs with their row runtime facts, in the order
 * given, through the same route-following read and per-read deadline as
 * {@link readTasksRunningChats}. A chat tab without its row facts comes from a
 * host that does not project them (an older daemon) and is unreadable, never
 * read as empty.
 */
export async function readTasksChatRows(
  projectId: string,
  taskIds: readonly string[],
): Promise<TaskChatRowSource[][]> {
  return readEachTask(taskIds, async (taskId) => {
    const { snapshot, turnState } = await readScopedTaskSnapshot(
      projectId,
      taskId,
      TASK_LISTING_READER,
    );
    return snapshot.tabs.items.flatMap((tab): TaskChatRowSource[] => {
      if (tab.kind === 'file') return [];
      const { facts, settings, storedTitle } = tab;
      const runtime = snapshot.runtimeByChatId[tab.chatId];
      if (
        !facts ||
        !settings ||
        storedTitle === undefined ||
        (runtime && !runtime.evidence)
      )
        throw new Error('The host does not project chat row facts.');
      return [
        {
          tab: { ...tab, facts, settings, storedTitle },
          runtime: chatRuntimeEvidence(
            runtime?.evidence
              ? {
                  status: runtime.status,
                  ...(runtime.lastActivityAt === undefined
                    ? {}
                    : { lastActivityAt: runtime.lastActivityAt }),
                  evidence: runtime.evidence,
                }
              : undefined,
            turnState(tab.chatId),
            snapshot.queue
              .filter((row) => row.chatId === tab.chatId)
              .reduce((count, row) => count + row.entries.length, 0),
          ),
        },
      ];
    });
  });
}

/**
 * CAN-10128: the stored facts that decide whether an agent creation may reuse
 * an empty chat. Electron main's reuse rule reads only these, from a legacy
 * tab or from the core snapshot, so both decide alike. Absent values are
 * `undefined`, never `null`.
 */
export type ReusableChatFacts = {
  kind: 'chat' | 'file';
  messageCount: number;
  interfaceMode: ChatInterfaceMode | undefined;
  model: string | undefined;
  defaultStampModel: string | undefined;
  /** The stored harness, else the stored provider. */
  harness: string | undefined;
  modelExplicitlyChosen?: boolean;
  billingExplicitlyChosen?: boolean;
};

/**
 * CAN-10128: whether an agent may send into a chat tab: not a file tab, not
 * read-only (archived) and its session current. One rule for every target.
 */
export function acceptsAgentInput(chat: {
  kind: 'chat' | 'file' | undefined;
  readOnly: boolean | undefined;
  stale: boolean;
}): boolean {
  return chat.kind !== 'file' && chat.readOnly !== true && !chat.stale;
}

/** CAN-10128: one chat tab of a task, as agent messaging targets it. */
export type TaskChatTarget = {
  chatId: string;
  /** The stored title, not the custom title. */
  title: string;
  acceptsInput: boolean;
  /** The stored harness, which a replayed creation re-pins. */
  executionHarness: string | undefined;
  reuse: ReusableChatFacts;
};

/** CAN-10128: a task's chat targets, in tab order, and its tab count. */
export type TaskChatTargets = {
  /** Every tab, file tabs included. */
  tabCount: number;
  targets: TaskChatTarget[];
};

const AGENT_MESSAGING_READER = desktopChatReader('agent-messaging');

/**
 * CAN-10128: a task's chat targets for agent messaging, through the same
 * route-following read and deadline as the chat listings. A chat tab without
 * its stored facts comes from a host older than this read (an older daemon)
 * and is unreadable, never read as empty.
 */
export async function readTaskChatTargets(
  projectId: string,
  taskId: string,
): Promise<TaskChatTargets> {
  const [read] = await readEachTask([taskId], async (scopedTaskId) => {
    const { snapshot } = await readScopedTaskSnapshot(
      projectId,
      scopedTaskId,
      AGENT_MESSAGING_READER,
    );
    const targets = snapshot.tabs.items.flatMap((tab): TaskChatTarget[] => {
      if (tab.kind === 'file') return [];
      const { facts, settings, storedTitle } = tab;
      if (
        !facts ||
        !settings ||
        facts.messageCount === undefined ||
        storedTitle === undefined
      )
        throw new Error('The host does not project chat target facts.');
      return [
        {
          chatId: tab.chatId,
          title: storedTitle,
          acceptsInput: acceptsAgentInput({
            kind: tab.kind,
            readOnly: tab.readOnly,
            stale: facts.staleSession !== undefined,
          }),
          executionHarness: settings.executionHarness ?? undefined,
          reuse: {
            kind: tab.kind,
            messageCount: facts.messageCount,
            interfaceMode: settings.interfaceMode ?? undefined,
            model: settings.model ?? undefined,
            defaultStampModel: facts.defaultStampModel,
            harness:
              settings.executionHarness ?? settings.providerId ?? undefined,
            ...(facts.modelExplicitlyChosen === undefined
              ? {}
              : { modelExplicitlyChosen: facts.modelExplicitlyChosen }),
            ...(facts.billingExplicitlyChosen === undefined
              ? {}
              : { billingExplicitlyChosen: facts.billingExplicitlyChosen }),
          },
        },
      ];
    });
    return { tabCount: snapshot.tabs.items.length, targets };
  });
  if (!read)
    throw new DiscoveryError(
      'execution_failed',
      'Chat state could not be read.',
    );
  return read;
}

/**
 * CAN-10128: one chat tab as App Advisor chat watchers read it: its creation
 * time, its input ledger evidence and its queued inputs, through the same
 * reducers on every host and route.
 */
export interface WatcherChat {
  chatId: string;
  createdAt: string;
  inputs: CoreChatWatcherInputs;
  queuedInputs: Array<{ queueId: string; inputId: string }>;
}

const WATCHER_READER = desktopChatReader('app-advisor-watchers');

/**
 * CAN-10128: a watcher's chat state could not be read (a failed, hung or
 * older host, or an unreadable committed store). It is not a denial, so a
 * watcher refused for it keeps its terminal recoverable.
 */
export class WatcherChatUnreadableError extends DiscoveryError {
  public constructor() {
    super('execution_failed', 'Chat state could not be read.');
  }
}

/**
 * CAN-10128: whether committed chat reads for this scope go to the daemon:
 * the one route choice for watcher and task-tab reads. In process, and for
 * scopes the daemon does not serve (cowork, Bot and other unregistered
 * scopes), they keep main's own read, which for watchers starts no input
 * hydration or runtime recovery from inside a watcher mutation. Under the
 * daemon route, scopes the daemon already serves (including migration-mapped
 * cowork/standalone scopes before main's workspace registry finishes) read
 * from the daemon; an unserved scope the registry has not decided yet
 * (decided on its {@link ownerDecisionScope}, matching `daemonOwnsChatScope`
 * and `runningAutomationQueueTurn`) is unreadable, never main's store.
 */
export function committedChatReadsCore(scope: {
  projectId: string;
  worktreeId: string;
}): boolean {
  if (selectAgentHostRoute() !== 'daemon') return false;
  if (daemonServesChatScope(scope)) return true;
  if (!daemonChatScopeDecided(ownerDecisionScope(scope)))
    throw new DiscoveryError(
      'execution_failed',
      'Chat state could not be read.',
    );
  return false;
}

/** CAN-10128: one tab of a task, as pipeline and automation checks read it. */
export type TaskTab = {
  chatId: string;
  kind: 'chat' | 'file';
  /** Archived: agents may not send into it. */
  readOnly: boolean;
};

const TASK_TABS_READER = desktopChatReader('pipelines-automations');

/**
 * CAN-10128: a task's tabs, in tab order, for the pipeline and automation
 * chat checks. Under the daemon route a served scope is read through
 * `core.chat.snapshot.get` with the listing deadline and scope check;
 * otherwise main's tabs file, as before. Only the id, kind and archived flag
 * are read, which every host projects. A failed, hung, mis-scoped or
 * undecided read throws the one unreadable error, never an empty task.
 */
export async function readTaskTabs(
  projectId: string,
  taskId: string,
): Promise<TaskTab[]> {
  const workspaceId = resolveCoworkWorkspaceId(projectId);
  if (!committedChatReadsCore({ projectId: workspaceId, worktreeId: taskId })) {
    const { tabs } = await readChatTabsFile(projectId, taskId);
    return tabs.map((tab) => ({
      chatId: tab.id,
      kind: tab.kind ?? 'chat',
      readOnly: tab.readOnly === true,
    }));
  }
  return readServedTaskTabs(projectId, taskId);
}

/** The daemon half of {@link readTaskTabs}, once the route is decided. */
async function readServedTaskTabs(
  projectId: string,
  taskId: string,
): Promise<TaskTab[]> {
  const [tabs] = await readEachTask([taskId], async (scopedTaskId) => {
    const { snapshot } = await readScopedTaskSnapshot(
      projectId,
      scopedTaskId,
      TASK_TABS_READER,
    );
    return snapshot.tabs.items.map((tab) => ({
      chatId: tab.chatId,
      kind: tab.kind,
      readOnly: tab.readOnly === true,
    }));
  });
  if (!tabs)
    throw new DiscoveryError(
      'execution_failed',
      'Chat state could not be read.',
    );
  return tabs;
}

export { TaskChatSettingsUnservedError } from './errors';

/**
 * CAN-10128: where a read of a chat's stored dispatch settings goes (every
 * `buildExistingTabDispatchOptions` caller, and watcher delivery).
 */
export type TaskChatSettingsRoute =
  /** Main's tabs file is the authority: read it, as before. */
  | { kind: 'main' }
  /** Daemon-served task: no chat tab with this id. */
  | { kind: 'missing' }
  /** Daemon-served chat, archived. */
  | { kind: 'read_only' }
  /** Daemon-served chat whose settings main may not read. */
  | { kind: 'settings_unserved' };

/**
 * CAN-10128: whether main's own store answers a settings read of this task's
 * chats (in process, or a scope the daemon does not serve), decided without
 * a read so a polling caller can skip a served chat. An undecided scope
 * throws the unreadable error.
 */
export function taskChatSettingsReadByMain(
  projectId: string,
  taskId: string,
): boolean {
  return !committedChatReadsCore({
    projectId: resolveCoworkWorkspaceId(projectId),
    worktreeId: taskId,
  });
}

/**
 * CAN-10128: the one gate for every reader of
 * `buildExistingTabDispatchOptions` and the pipeline and automation checks.
 * Main never builds a daemon-served chat's settings from its own store: the
 * route is decided once, then presence and the archived flag
 * come from `core.chat.snapshot.get`. A failed, hung, mis-scoped or undecided
 * read throws the one unreadable error, never `missing`.
 */
export async function routeTaskChatSettingsRead(
  projectId: string,
  taskId: string,
  chatId: string,
): Promise<TaskChatSettingsRoute> {
  if (taskChatSettingsReadByMain(projectId, taskId)) return { kind: 'main' };
  const tab = (await readServedTaskTabs(projectId, taskId)).find(
    (candidate) => candidate.chatId === chatId && candidate.kind === 'chat',
  );
  if (!tab) return { kind: 'missing' };
  return tab.readOnly ? { kind: 'read_only' } : { kind: 'settings_unserved' };
}

/**
 * CAN-10128: a task's chat tabs as watchers read them. Under the daemon
 * route, a served scope is read through `core.chat.snapshot.get` with the
 * listing deadline; a chat tab or runtime record without the watcher facts
 * comes from an older host and makes the read fail, never read as empty.
 * Otherwise main's committed snapshot is projected through the same reducers.
 */
export async function readTaskWatcherChats(
  projectId: string,
  taskId: string,
): Promise<WatcherChat[]> {
  try {
    return await readWatcherChats(projectId, taskId);
  } catch {
    throw new WatcherChatUnreadableError();
  }
}

async function readWatcherChats(
  projectId: string,
  taskId: string,
): Promise<WatcherChat[]> {
  const workspaceId = resolveCoworkWorkspaceId(projectId);
  if (!committedChatReadsCore({ projectId: workspaceId, worktreeId: taskId })) {
    const snapshot = await readCommittedTaskSnapshot(projectId, taskId);
    return snapshot.tabsFile.tabs.flatMap((tab): WatcherChat[] => {
      if (tab.kind === 'file') return [];
      const runtime = snapshot.runtimeByChatId[tab.id];
      return [
        {
          chatId: tab.id,
          createdAt: tab.createdAt,
          // Main's own store reads the whole ledger; only the wire is capped.
          inputs: chatWatcherInputs(tab, Number.POSITIVE_INFINITY),
          queuedInputs: runtime ? chatQueuedInputs(runtime) : [],
        },
      ];
    });
  }
  const [chats] = await readEachTask([taskId], async (scopedTaskId) => {
    const { snapshot } = await readScopedTaskSnapshot(
      projectId,
      scopedTaskId,
      WATCHER_READER,
    );
    return snapshot.tabs.items.flatMap((tab): WatcherChat[] => {
      if (tab.kind === 'file') return [];
      const inputs = tab.facts?.watcherInputs;
      const runtime = snapshot.runtimeByChatId[tab.chatId];
      if (!inputs || (runtime && !runtime.queuedInputs))
        throw new Error('The host does not project watcher facts.');
      return [
        {
          chatId: tab.chatId,
          createdAt: tab.createdAt,
          inputs,
          queuedInputs: runtime?.queuedInputs ?? [],
        },
      ];
    });
  });
  if (!chats)
    throw new DiscoveryError(
      'execution_failed',
      'Chat state could not be read.',
    );
  return chats;
}

/**
 * Read each task in turn, each read with its own deadline. The first read
 * that fails or runs out of time ends the loop, so no further reads start;
 * every failure is the same unreadable error, which never echoes input.
 */
async function readEachTask<T>(
  taskIds: readonly string[],
  read: (taskId: string) => Promise<T>,
): Promise<T[]> {
  const result: T[] = [];
  for (const taskId of taskIds) {
    try {
      result.push(await withChatReadDeadline(read(taskId)));
    } catch {
      throw new DiscoveryError(
        'execution_failed',
        'Chat state could not be read.',
      );
    }
  }
  return result;
}

/**
 * One chat run state per chat tab in a task, read through
 * `core.chat.snapshot.get`, so the dispatcher routes it to whichever host
 * serves chat state (the daemon agent host or the in-process service). The
 * compatibility read behind {@link readTaskRuntimeSnapshot} refuses under the
 * daemon route. A mis-scoped answer is unreadable.
 */
async function readTaskChats(
  projectId: string,
  taskId: string,
  caller: CanopyCallerDescriptor,
): Promise<ChatRunState[]> {
  const { snapshot, turnState } = await readScopedTaskSnapshot(
    projectId,
    taskId,
    caller,
  );
  return snapshot.tabs.items
    .filter((tab) => tab.kind !== 'file')
    .map((tab) => {
      const terminal = turnState(tab.chatId);
      if (
        terminal === 'starting' ||
        terminal === 'running' ||
        terminal === 'cleaning_up'
      )
        return 'running';
      return chatRunState(snapshot, tab.chatId);
    });
}

/**
 * A task's core chat snapshot, read through the dispatcher's route, with the
 * scope checked and the managed-terminal turn states keyed to it. A
 * mis-scoped answer is unreadable.
 */
async function readScopedTaskSnapshot(
  projectId: string,
  taskId: string,
  caller: CanopyCallerDescriptor,
): Promise<{
  snapshot: CoreChatSnapshot;
  turnState: (chatId: string) => ClaudeTerminalTurnState | undefined;
}> {
  const workspaceId = resolveCoworkWorkspaceId(projectId);
  const snapshot = await readChatSnapshot(
    { projectId: workspaceId, worktreeId: taskId },
    caller,
  );
  if (snapshot.workspaceId !== workspaceId || snapshot.worktreeId !== taskId)
    throw new DiscoveryError(
      'execution_failed',
      'Chat state could not be read.',
    );
  const turnState = await claudeTerminalTurnStates();
  return {
    snapshot,
    turnState: (chatId) =>
      turnState({ projectId: workspaceId, worktreeId: taskId, chatId }),
  };
}

function chatRunState(
  snapshot: CoreChatSnapshot,
  chatId: string,
): ChatRunState {
  const runtime = snapshot.runtimeByChatId[chatId];
  // Queued messages come from the queue rows, the source
  // `projectRuntimeEvidence` reads; a runtime record's own queued ids are not
  // evidence.
  const queued = snapshot.queue.some(
    (row) => row.chatId === chatId && row.entries.length > 0,
  );
  if (!runtime) return queued ? 'queued' : 'unknown';
  // A queued message waits behind an idle, finished or waiting turn, not a
  // failed or interrupted one, as `projectRuntimeEvidence` reads it.
  if (queued && reQueueable(runtime.status)) return 'queued';
  return statusRunState(runtime.status, runtime.lastActivityAt);
}

function statusRunState(
  status: CoreChatStatus,
  lastActivityAt: number | undefined,
): ChatRunState {
  switch (status) {
    case 'starting':
    case 'streaming':
    case 'completing':
      return 'running';
    case 'queued':
      return 'queued';
    case 'awaiting_input':
      return 'awaiting_input';
    case 'idle':
      return lastActivityAt !== undefined && Number.isFinite(lastActivityAt)
        ? 'settled'
        : 'unknown';
    case 'completed':
    case 'failed':
    case 'cancelled':
    case 'interrupted':
      return 'settled';
  }
}

function reQueueable(status: CoreChatStatus): boolean {
  return (
    status === 'idle' ||
    status === 'completed' ||
    status === 'cancelled' ||
    status === 'awaiting_input'
  );
}

/** The Bot count: a chat that runs, waits to run or waits on a person counts. */
function activity(state: ChatRunState): ChatActivity {
  switch (state) {
    case 'running':
    case 'queued':
    case 'awaiting_input':
      return 'active';
    case 'settled':
      return 'settled';
    case 'unknown':
      return 'unknown';
  }
}

/**
 * The listings: observed running chats only, not queued-only tasks. A chat
 * waiting on a person or with no evidence leaves the answer unknown.
 */
function anyRunning(states: readonly ChatRunState[]): boolean | null {
  if (states.includes('running')) return true;
  return states.some(
    (state) => state === 'unknown' || state === 'awaiting_input',
  )
    ? null
    : false;
}

/** A chat read bounded by {@link TASK_CHAT_READ_DEADLINE_MS}; the timer is always cleared. */
export function withChatReadDeadline<T>(read: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('Chat state read timed out.')),
      TASK_CHAT_READ_DEADLINE_MS,
    );
  });
  return Promise.race([read, deadline]).finally(() => clearTimeout(timer));
}

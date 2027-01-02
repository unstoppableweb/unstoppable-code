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
import {
  isServiceBusy,
  readRepeatingWhileBusy,
  SERVICE_BUSY_READ_MESSAGE,
} from '../canopy-runtime/service-overload-repeat';
import { readChatTabsFile } from '../lib/chat-tabs-reader';
import {
  desktopChatReader,
  readChatSnapshot,
} from '../lib/chat-snapshot-reader';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import { claudeTerminalTurnStates } from '../lib/terminal-driven-chat';
import { DiscoveryError } from './errors';
import { readCommittedTaskSnapshot, readTaskSnapshot } from './sources';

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

export function runtimeStateFromEvidence(
  runtime: ChatRuntimeState | undefined,
): RuntimeState {
  return runtime ? runtimeStateFromSummary(summaryOf(runtime)) : 'unknown';
}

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

export type ChatActivity = 'active' | 'settled' | 'unknown';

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

export const TASK_CHAT_READ_DEADLINE_MS = 30_000;

export async function readTaskChatActivity(
  projectId: string,
  taskId: string,
): Promise<ChatActivity[]> {
  const states = await readTaskChats(projectId, taskId, BOT_WORK_LIMIT_READER);
  return states.map(activity);
}

export type TaskRunningChats = {
  chatCount: number;
  hasRunningChats: boolean | null;
};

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

export type TaskChatRowSource = {
  tab: CoreChatTab & {
    facts: NonNullable<CoreChatTab['facts']>;
    settings: NonNullable<CoreChatTab['settings']>;
    storedTitle: string;
  };
  runtime: ProjectedRuntimeEvidence;
};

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

export async function isMessageQueued(
  projectId: string,
  taskId: string,
  chatId: string,
  queuedMessageId: string,
): Promise<boolean> {
  const [queued] = await readEachTask([taskId], async () => {
    const { snapshot } = await readScopedTaskSnapshot(
      projectId,
      taskId,
      TASK_LISTING_READER,
    );
    return snapshot.queue.some(
      (row) =>
        row.chatId === chatId &&
        row.entries.some(({ id }) => id === queuedMessageId),
    );
  });
  return queued === true;
}

export type ReusableChatFacts = {
  kind: 'chat' | 'file';
  messageCount: number;
  interfaceMode: ChatInterfaceMode | undefined;
  model: string | undefined;
  defaultStampModel: string | undefined;
  harness: string | undefined;
  modelExplicitlyChosen?: boolean;
  billingExplicitlyChosen?: boolean;
};

export function acceptsAgentInput(chat: {
  kind: 'chat' | 'file' | undefined;
  readOnly: boolean | undefined;
  stale: boolean;
}): boolean {
  return chat.kind !== 'file' && chat.readOnly !== true && !chat.stale;
}

export type TaskChatTarget = {
  chatId: string;
  title: string;
  acceptsInput: boolean;
  executionHarness: string | undefined;
  reuse: ReusableChatFacts;
};

export type TaskChatTargets = {
  tabCount: number;
  targets: TaskChatTarget[];
};

const AGENT_MESSAGING_READER = desktopChatReader('agent-messaging');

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

export interface WatcherChat {
  chatId: string;
  createdAt: string;
  inputs: CoreChatWatcherInputs;
  queuedInputs: Array<{ queueId: string; inputId: string }>;
}

const WATCHER_READER = desktopChatReader('app-advisor-watchers');

export class WatcherChatUnreadableError extends DiscoveryError {
  public constructor(message = 'Chat state could not be read.') {
    super('execution_failed', message);
  }
}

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

export type TaskTab = {
  chatId: string;
  kind: 'chat' | 'file';
  readOnly: boolean;
};

const TASK_TABS_READER = desktopChatReader('pipelines-automations');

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

interface TaskReadOptions {
  readonly askOnce?: true;
}

function readTaskSnapshotForSend(
  projectId: string,
  taskId: string,
  caller: CanopyCallerDescriptor,
  { askOnce }: TaskReadOptions,
): ReturnType<typeof readScopedTaskSnapshot> {
  const read = (): ReturnType<typeof readScopedTaskSnapshot> =>
    readScopedTaskSnapshot(projectId, taskId, caller);
  return askOnce
    ? read()
    : readRepeatingWhileBusy(
        read,
        new Date(Date.now() + TASK_CHAT_READ_DEADLINE_MS).toISOString(),
      );
}

async function readServedTaskTabs(
  projectId: string,
  taskId: string,
  options: TaskReadOptions = {},
): Promise<TaskTab[]> {
  const [tabs] = await readEachTask([taskId], async (scopedTaskId) => {
    const { snapshot } = await readTaskSnapshotForSend(
      projectId,
      scopedTaskId,
      TASK_TABS_READER,
      options,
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

export type TaskChatSettingsRoute =
  | { kind: 'main' }
  | { kind: 'missing' }
  | { kind: 'read_only' }
  | { kind: 'settings_unserved' };

export function taskChatSettingsReadByMain(
  projectId: string,
  taskId: string,
): boolean {
  return !committedChatReadsCore({
    projectId: resolveCoworkWorkspaceId(projectId),
    worktreeId: taskId,
  });
}

export async function routeTaskChatSettingsRead(
  projectId: string,
  taskId: string,
  chatId: string,
  options?: TaskReadOptions,
): Promise<TaskChatSettingsRoute> {
  if (taskChatSettingsReadByMain(projectId, taskId)) return { kind: 'main' };
  const tab = (await readServedTaskTabs(projectId, taskId, options)).find(
    (candidate) => candidate.chatId === chatId && candidate.kind === 'chat',
  );
  if (!tab) return { kind: 'missing' };
  return tab.readOnly ? { kind: 'read_only' } : { kind: 'settings_unserved' };
}

export async function readTaskWatcherChats(
  projectId: string,
  taskId: string,
  options: TaskReadOptions = {},
): Promise<WatcherChat[]> {
  try {
    return await readWatcherChats(projectId, taskId, options);
  } catch (error) {
    throw new WatcherChatUnreadableError(
      error instanceof Error && error.message === SERVICE_BUSY_READ_MESSAGE
        ? error.message
        : undefined,
    );
  }
}

async function readWatcherChats(
  projectId: string,
  taskId: string,
  options: TaskReadOptions,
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
          inputs: chatWatcherInputs(tab, Number.POSITIVE_INFINITY),
          queuedInputs: runtime ? chatQueuedInputs(runtime) : [],
        },
      ];
    });
  }
  const [chats] = await readEachTask([taskId], async (scopedTaskId) => {
    const { snapshot } = await readTaskSnapshotForSend(
      projectId,
      scopedTaskId,
      WATCHER_READER,
      options,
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

async function readEachTask<T>(
  taskIds: readonly string[],
  read: (taskId: string) => Promise<T>,
): Promise<T[]> {
  const result: T[] = [];
  for (const taskId of taskIds) {
    try {
      result.push(await withChatReadDeadline(read(taskId)));
    } catch (error) {
      throw new DiscoveryError(
        'execution_failed',
        isServiceBusy(error)
          ? SERVICE_BUSY_READ_MESSAGE
          : 'Chat state could not be read.',
      );
    }
  }
  return result;
}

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
  const queued = snapshot.queue.some(
    (row) => row.chatId === chatId && row.entries.length > 0,
  );
  if (!runtime) return queued ? 'queued' : 'unknown';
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

function anyRunning(states: readonly ChatRunState[]): boolean | null {
  if (states.includes('running')) return true;
  return states.some(
    (state) => state === 'unknown' || state === 'awaiting_input',
  )
    ? null
    : false;
}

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

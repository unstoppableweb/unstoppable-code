import { randomUUID } from 'node:crypto';
import {
  WORKER_AGENT_APPROVAL_MODES,
  type CoreActivityBgProcessStopOutcome,
  type CoreActivityLiveBgTask,
  type CoreActivityLiveBgTasksChangesItem,
  type CoreActivityLiveBgTasksChatState,
  type SpawnedBy,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '@canopy/core-runtime';
import { getAnsweredMessageId } from '@canopy/core-runtime/node/agent/answered-message';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import {
  capLiveBgTasks,
  CORE_ACTIVITY_LIVE_BG_TASKS_MORE_ID,
} from '@canopy/core-runtime/node/activity/bg-tasks';
import { isPluginFreeClaudeTurn } from '@canopy/core-runtime/node/agent/daemon-host-protocol';
import type { WorkerAgentTurnRunParams } from '@canopy/protocol/canopy-core';
import type { ChatTurnRunOutcome } from './chat-host-ports';
import { isInputPickup } from './agent-claude-follow-ups';
import {
  daemonClaudeOwnKey,
  type DaemonClaudeOwnKeySource,
} from './agent-claude-own-key';
import { endDaemonPromptSuggestionWaits } from './agent-claude-suggestions';
import { registerDaemonAgentSessionEnder } from './agent-worktree-closing';
import type { DaemonClaudeLiveSettings } from './chat-turn-session-reuse';
import {
  DAEMON_CHAT_LATE_ANSWER_NOT_SAVED,
  DAEMON_CHAT_WAKE_NOT_SAVED,
  DAEMON_CHAT_WAKE_NOT_SAVED_BUSY,
  DAEMON_CHAT_WAKE_PART_NOT_SAVED,
  DAEMON_CHAT_WAKE_SETTLE_LIMIT_MS,
  DAEMON_CHAT_WAKE_SETTLE_RETRY_MS,
  holdDaemonChatWake,
  noticeDaemonChatWake,
  type DaemonChatWakeHold,
  type DaemonChatWakeRequest,
  type DaemonChatWakeRun,
} from './chat-turn-wake';

export type WorkerAgentApprovalMode =
  (typeof WORKER_AGENT_APPROVAL_MODES)[number];

export interface KeptClaudeAgent {
  destroy(): unknown;
  interrupt(): Promise<unknown>;
  setApprovalMode(mode: WorkerAgentApprovalMode): Promise<unknown>;
  isAlive?(): boolean;
  stopTask?(taskId: string): Promise<CoreActivityBgProcessStopOutcome>;
}

export interface KeptClaudeChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export const DAEMON_CLAUDE_KEPT_IDLE_MS = 10 * 60_000;
export const DAEMON_CLAUDE_KEPT_MAX = 8;
export const DAEMON_CLAUDE_WAKE_BUFFER_BYTES = 8 * 1024 * 1024;
export const DAEMON_CLAUDE_WAKE_TOOL_WAIT_MS =
  DAEMON_CHAT_WAKE_SETTLE_LIMIT_MS + 5_000;
export const DAEMON_CLAUDE_WAKE_STOP_DEADLINE_MS = 10_000;
export const DAEMON_CLAUDE_KEPT_CHECK_MS = 5_000;
export const DAEMON_CLAUDE_KEPT_ANSWER_WAIT_MS = 120_000;
export const DAEMON_CLAUDE_TASK_OUTPUT_KEEP_MS = 10 * 60_000;
export const DAEMON_CLAUDE_TASK_OUTPUT_KEEP_CHATS = 32;

export const DAEMON_CLAUDE_KEPT_NO_SESSION =
  'No turn is running in this chat, so the tool was not run.';
export const DAEMON_CLAUDE_KEPT_ASKS =
  'This tool needs your approval, but no turn is running to ask you. Send a message in the chat to continue.';
export const DAEMON_CLAUDE_KEPT_MODE_UNKNOWN =
  "The chat's approval mode is being changed or isn't known, so the tool was not run.";
export const DAEMON_CLAUDE_KEPT_SIGNED_OUT =
  'Claude is signed out or uses another account now, so the tool was not run.';
export const DAEMON_CLAUDE_KEPT_REMOTE =
  'This work was started from another device, so its tools need a running turn.';
export const DAEMON_CLAUDE_KEPT_ENDED_REASONS = {
  plan: 'your message was sent in plan mode, which runs in a new Claude session',
  'plan-on': 'plan mode was turned on for this chat',
  settings: "the chat's settings changed, which needs a new Claude session",
  'new-session': 'your message needed a new Claude session',
  'full-access': 'Full access was turned off',
  'approval-unknown':
    "the chat's approval mode changed and this Claude session's own mode couldn't be confirmed",
  account: 'Claude was signed out or switched to another account',
  payer: 'what pays for this chat changed',
  lease: 'the connection that paid for it was lost',
  plugins: "the chat's plugins changed, which needs a new Claude session",
  'plugins-refused': "the chat's plugins could no longer be loaded",
  'no-answer': 'Claude stopped responding',
  'agent-settings':
    "this project's agent settings changed and nobody has agreed to the change yet",
  'host-restart':
    'a stopped message never ended, so the agents had to be restarted',
} as const;
export type DaemonClaudeKeptEndReason =
  keyof typeof DAEMON_CLAUDE_KEPT_ENDED_REASONS;

export function daemonClaudeKeptEndedNotice(
  reason: DaemonClaudeKeptEndReason,
): string {
  return `Background work in this chat was stopped because ${DAEMON_CLAUDE_KEPT_ENDED_REASONS[reason]}.`;
}

export function noticeDaemonClaudeWorkEnded(
  chat: KeptClaudeChat,
  reason: DaemonClaudeKeptEndReason,
): void {
  void noticeDaemonChatWake(
    {
      scope: { projectId: chat.projectId, worktreeId: chat.worktreeId },
      chatId: chat.chatId,
    },
    daemonClaudeKeptEndedNotice(reason),
  ).catch(() => undefined);
}

export const DAEMON_CLAUDE_KEPT_WAKE_NOT_HELD =
  "The answer after the background work couldn't be saved, so the tool was not run.";

export const DAEMON_WORK_IN_OTHER_CLAUDE_FOLDER =
  "This message wasn't sent, because work from an earlier message is still running in another Claude folder or on another login there. Send it again when that work has ended.";
export const DAEMON_BOT_WORK_HAS_OLD_SETTINGS =
  "This Bot is still working in the background with settings that have changed since, so your message wasn't sent. Send it again when that work has ended.";

export function claudeTurnKeepsSession(
  params: WorkerAgentTurnRunParams,
): boolean {
  const { launch } = params;
  if (!launch) return false;
  return (
    isPluginFreeClaudeTurn(params) &&
    launch.mode.planMode !== true &&
    launch.session.fork === null &&
    launch.session.reconstructionSeedId === null &&
    launch.prompt.blocks.every((block) => block.type === 'text')
  );
}

export function claudeResultEnds(data: unknown, messageId: string): boolean {
  const end = rootEndOf(data);
  if (!end) return false;
  const tagged = end.canopy_turn_user_message_id;
  if (typeof tagged === 'string') return tagged === messageId;
  return typeof end.canopy_wake_turn_id !== 'string';
}

export function claudeStartedMessage(
  data: unknown,
  messageId: string,
): boolean {
  return (
    isRecord(data) &&
    typeof data.session_id === 'string' &&
    startedCommand(data) &&
    getAnsweredMessageId(data) === messageId
  );
}

function isRootContinuation(data: unknown): boolean {
  return (
    isRecord(data) &&
    (data.type === 'assistant' || data.type === 'user') &&
    typeof data.parent_tool_use_id !== 'string'
  );
}

function isRootAnswer(data: unknown): boolean {
  return (
    isRecord(data) &&
    data.parent_tool_use_id == null &&
    data.type !== 'system' &&
    data.type !== 'command_lifecycle'
  );
}

function rootEndOf(data: unknown): Record<string, unknown> | undefined {
  return isRecord(data) &&
    data.parent_tool_use_id == null &&
    (data.type === 'result' || data.type === 'error') &&
    data.canopy_session_continues !== true
    ? data
    : undefined;
}

const isRootEnd = (data: unknown): boolean => rootEndOf(data) !== undefined;

function withoutMessageTag(data: unknown): unknown {
  if (!isRecord(data) || !('canopy_turn_user_message_id' in data)) return data;
  const { canopy_turn_user_message_id: _tag, ...untagged } = data;
  void _tag;
  return untagged;
}

function rootSystem(
  data: unknown,
  subtype: string,
): Record<string, unknown> | undefined {
  return isRecord(data) &&
    data.type === 'system' &&
    data.subtype === subtype &&
    data.parent_tool_use_id == null
    ? data
    : undefined;
}

function wakeCause(data: unknown): SpawnedBy | undefined {
  const event = rootSystem(data, 'task_notification');
  if (
    !event ||
    event.ambient === true ||
    (event.status !== 'completed' &&
      event.status !== 'failed' &&
      event.status !== 'stopped') ||
    typeof event.task_id !== 'string'
  )
    return undefined;
  return {
    taskId: event.task_id,
    ...(typeof event.tool_use_id === 'string' && {
      toolUseId: event.tool_use_id,
    }),
  };
}

function endedTask(data: unknown): { readonly taskId: string } | undefined {
  const event = rootSystem(data, 'task_updated');
  const status = isRecord(event?.patch) ? event.patch.status : undefined;
  return typeof event?.task_id === 'string' &&
    typeof status === 'string' &&
    TERMINAL_STATUSES.has(status)
    ? { taskId: event.task_id }
    : undefined;
}

function startedCommand(data: unknown): boolean {
  return (
    isRecord(data) &&
    data.type === 'command_lifecycle' &&
    data.state === 'started' &&
    data.parent_tool_use_id == null &&
    typeof data.command_uuid === 'string'
  );
}

function toolResultCallId(message: unknown): string | undefined {
  if (!isRecord(message) || !Array.isArray(message.content)) return undefined;
  for (const block of message.content as unknown[])
    if (
      isRecord(block) &&
      block.type === 'tool_result' &&
      typeof block.tool_use_id === 'string'
    )
      return block.tool_use_id;
  return undefined;
}

function isCloseBlockingTaskType(taskType: string | undefined): boolean {
  if (taskType === undefined) return false;
  return taskType !== 'local_bash' && taskType !== 'mcp_task';
}

const TRACKED_MAX = 256;
const trimOldest = <K>(tracked: Map<K, unknown> | Set<K>): void => {
  while (tracked.size > TRACKED_MAX) {
    const oldest = tracked.keys().next();
    if (oldest.done) return;
    tracked.delete(oldest.value);
  }
};

export interface ClaudeLiveTask {
  readonly taskId: string;
  toolUseId?: string;
  description?: string;
  taskType?: string;
  status: 'pending' | 'running' | 'paused';
  background: boolean;
  readonly startedInForeground?: boolean;
  phase?: string;
  summary?: string;
}

const TEXT_MAX = 500;
const text = (record: unknown, key: string): string | undefined => {
  if (!isRecord(record)) return undefined;
  const value = record[key];
  return typeof value === 'string' && value.length > 0
    ? value.slice(0, TEXT_MAX)
    : undefined;
};
const TERMINAL_STATUSES = new Set([
  'completed',
  'failed',
  'stopped',
  'killed',
  'cancelled',
  'canceled',
]);
const ALWAYS_BACKGROUND = new Set([
  'local_workflow',
  'remote_agent',
  'in_process_teammate',
]);
const BACKGROUND_ELIGIBLE = new Set(['local_agent', 'local_bash', 'mcp_task']);

function isBackgroundTask(
  taskType: string | undefined,
  isBackgrounded: unknown,
): boolean {
  if (taskType !== undefined && ALWAYS_BACKGROUND.has(taskType)) return true;
  if (taskType !== undefined && !BACKGROUND_ELIGIBLE.has(taskType)) return true;
  return isBackgrounded === true;
}

const liveStatusOf = (value: unknown): ClaudeLiveTask['status'] | undefined =>
  value === 'pending' || value === 'running' || value === 'paused'
    ? value
    : undefined;

const LIVE_RUNS_KEPT = 256;
export const LIVE_RUN_PLAN_MS = 120_000;

const ENDED_KEPT = 256;

const MAX_OUTPUT_RECORDS = 64;
const MAX_RECEIPT_CHARS = 4096;
const RECEIPT =
  /ID: ([A-Za-z0-9](?:[\w.-]*[\w-])?)\)?[^\n]*?Output is being written to:? ((?:[A-Za-z]:\\|\/)[^\n]*)/g;
const CLOSING =
  /^([^\n]*)\s+You will be notified (?:automatically )?when it completes\.?(?:\s[^\n]*)?$/;
const receiptPath = (rest: string): string =>
  (CLOSING.exec(rest)?.[1] ?? rest).trimEnd().replace(/\.$/, '');
const fieldText = (value: unknown, key: string): string | undefined => {
  const field = isRecord(value) ? value[key] : undefined;
  return typeof field === 'string' && field !== '' ? field : undefined;
};
function rememberRecord<T>(
  map: Map<string, T>,
  key: string,
  value: T,
  replace = false,
  live: (key: string) => boolean = () => false,
): void {
  if (map.has(key) && !replace) return;
  map.set(key, value);
  if (map.size <= MAX_OUTPUT_RECORDS) return;
  const keys = Array.from(map.keys());
  map.delete(keys.find((old) => !live(old)) ?? keys[0]);
}
function lastReceipt(block: Record<string, unknown>): [string, string] | null {
  const { content } = block;
  const body = Array.isArray(content)
    ? content.map((part) => fieldText(part, 'text') ?? '').join('\n')
    : typeof content === 'string'
      ? content
      : '';
  let last: [string, string] | null = null;
  for (const match of body.slice(-MAX_RECEIPT_CHARS).matchAll(RECEIPT))
    last = [match[1] ?? '', receiptPath(match[2] ?? '')];
  return last;
}

export class TaskOutputRecords {
  private readonly byTask = new Map<string, string>();
  private readonly byToolUse = new Map<string, [string, string]>();

  get(taskId: string): string | undefined {
    return this.byTask.get(taskId);
  }

  note(
    data: unknown,
    backgroundTaskOf: (toolUseId: string) => string | undefined,
    running: (taskId: string) => boolean = () => false,
  ): void {
    const keep = (taskId: string, outputFile: string, replace = false): void =>
      rememberRecord(this.byTask, taskId, outputFile, replace, running);
    if (!isRecord(data)) return;
    const taskId = fieldText(data, 'task_id');
    if (data.type === 'system' && taskId !== undefined) {
      const toolUseId = fieldText(data, 'tool_use_id');
      const pending = toolUseId ? this.byToolUse.get(toolUseId) : undefined;
      if (toolUseId && pending && backgroundTaskOf(toolUseId) === taskId) {
        this.byToolUse.delete(toolUseId);
        if (pending[0] === taskId) keep(taskId, pending[1]);
      }
      const patch = isRecord(data.patch) ? data.patch : undefined;
      const outputFile =
        fieldText(data, 'output_file') ??
        fieldText(patch, 'output_file') ??
        fieldText(patch, 'outputFile');
      const own =
        data.subtype === 'task_notification' || data.subtype === 'task_updated';
      if (own && outputFile) keep(taskId, outputFile, true);
      return;
    }
    const message = isRecord(data.message) ? data.message : undefined;
    if (data.type !== 'user' || !Array.isArray(message?.content)) return;
    for (const block of message.content as unknown[]) {
      const toolUseId = fieldText(block, 'tool_use_id');
      if (!toolUseId || !isRecord(block) || block.type !== 'tool_result')
        continue;
      const receipt = lastReceipt(block);
      if (!receipt) continue;
      const task = backgroundTaskOf(toolUseId);
      if (task === undefined)
        rememberRecord(this.byToolUse, toolUseId, receipt);
      else if (task === receipt[0]) keep(task, receipt[1]);
    }
  }
}

export class ClaudeLiveWork {
  readonly tasks = new Map<string, ClaudeLiveTask>();
  readonly ended = new Map<string, { readonly inForeground: boolean }>();
  readonly outputs = new TaskOutputRecords();
  readonly jobs = new Map<
    string,
    { readonly recurring: boolean; readonly toolUseId: string }
  >();
  private readonly cronCalls = new Map<string, 'CronCreate' | 'CronDelete'>();
  private readonly monitorCalls = new Set<string>();
  rootEnds = 0;

  observe(data: unknown): boolean {
    const changed = this.observeRoot(data);
    this.outputs.note(
      data,
      (toolUseId) =>
        [...this.tasks.values()].find(
          (task) => task.background && task.toolUseId === toolUseId,
        )?.taskId,
      (taskId) => this.tasks.has(taskId),
    );
    return changed;
  }

  private observeRoot(data: unknown): boolean {
    if (!isRecord(data) || data.parent_tool_use_id != null) return false;
    if (isRootEnd(data)) {
      this.rootEnds += 1;
      return false;
    }
    if (data.type === 'system') return this.observeTask(data);
    if (data.type === 'assistant' && isRecord(data.message)) {
      const content = data.message.content;
      if (Array.isArray(content))
        for (const block of content as unknown[])
          if (
            isRecord(block) &&
            block.type === 'tool_use' &&
            typeof block.id === 'string'
          ) {
            if (block.name === 'Monitor') {
              this.monitorCalls.add(block.id);
              trimOldest(this.monitorCalls);
            } else if (
              block.name === 'CronCreate' ||
              block.name === 'CronDelete'
            ) {
              this.cronCalls.set(block.id, block.name);
              trimOldest(this.cronCalls);
            }
          }
      return false;
    }
    if (data.type === 'user') {
      const callId = toolResultCallId(data.message);
      const call =
        callId === undefined ? undefined : this.cronCalls.get(callId);
      if (callId === undefined || call === undefined) return false;
      this.cronCalls.delete(callId);
      const result = data.tool_use_result;
      if (!isRecord(result) || typeof result.id !== 'string') return false;
      if (call === 'CronDelete') this.jobs.delete(result.id);
      else {
        this.jobs.set(result.id, {
          recurring: result.recurring !== false,
          toolUseId: callId,
        });
        trimOldest(this.jobs);
      }
    }
    return false;
  }

  finish(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    if (!task) return false;
    this.tasks.delete(taskId);
    this.ended.delete(taskId);
    this.ended.set(taskId, {
      inForeground: task.startedInForeground === true && !task.background,
    });
    while (this.ended.size > ENDED_KEPT) {
      const oldest = this.ended.keys().next();
      if (oldest.done) break;
      this.ended.delete(oldest.value);
    }
    return task.background;
  }

  private observeTask(data: Record<string, unknown>): boolean {
    if (data.ambient === true) return false;
    if (data.subtype === 'background_tasks_changed') {
      if (!Array.isArray(data.tasks)) return false;
      const listed = new Set<string>();
      let changed = false;
      for (const reported of data.tasks as unknown[]) {
        if (isRecord(reported) && reported.ambient === true) continue;
        const taskId = text(reported, 'task_id');
        if (taskId === undefined) continue;
        listed.add(taskId);
        const known = this.tasks.get(taskId);
        if (known) {
          if (!known.background) changed = true;
          known.background = true;
          continue;
        }
        const taskType = text(reported, 'task_type');
        this.tasks.set(taskId, {
          taskId,
          ...(taskType !== undefined && { taskType }),
          status: 'running',
          background: true,
        });
        changed = true;
      }
      for (const [taskId, task] of [...this.tasks])
        if (task.background && !listed.has(taskId) && this.finish(taskId))
          changed = true;
      return changed;
    }
    const taskId = text(data, 'task_id');
    if (taskId === undefined) return false;
    if (data.subtype === 'task_started') {
      const taskType = text(data, 'task_type');
      const toolUseId = text(data, 'tool_use_id');
      const description = text(data, 'description');
      const background = isBackgroundTask(taskType, data.is_backgrounded);
      this.tasks.set(taskId, {
        taskId,
        ...(toolUseId !== undefined && { toolUseId }),
        ...(description !== undefined && { description }),
        ...(taskType !== undefined && { taskType }),
        status: liveStatusOf(data.status) ?? 'running',
        background,
        startedInForeground:
          data.is_backgrounded === false &&
          this.tasks.get(taskId)?.background !== true,
      });
      return background;
    }
    const task = this.tasks.get(taskId);
    if (data.subtype === 'task_updated') {
      const patch = isRecord(data.patch) ? data.patch : undefined;
      if (!patch || !task) return false;
      const was = task.background;
      if (patch.is_backgrounded === true) task.background = true;
      const status = patch.status;
      if (typeof status === 'string' && TERMINAL_STATUSES.has(status))
        return this.finish(taskId);
      const description = text(patch, 'description');
      if (description !== undefined) task.description = description;
      const next = liveStatusOf(status);
      if (next !== undefined) task.status = next;
      return task.background || was;
    }
    if (data.subtype === 'task_progress') {
      if (!task) return false;
      const phase = text(data, 'description');
      const summary = text(data, 'summary');
      if (phase !== undefined) task.phase = phase;
      if (summary !== undefined) task.summary = summary;
      return task.background;
    }
    if (data.subtype === 'task_notification') {
      const status = data.status;
      if (typeof status === 'string' && !TERMINAL_STATUSES.has(status))
        return false;
      return this.finish(taskId);
    }
    return false;
  }

  fired(): SpawnedBy | undefined {
    if (this.jobs.size > 1) return { scheduled: true };
    const only = this.jobs.entries().next();
    if (only.done) return undefined;
    const [jobId, job] = only.value;
    if (!job.recurring) this.jobs.delete(jobId);
    return { scheduled: true, toolUseId: job.toolUseId };
  }

  eventCause(): SpawnedBy | undefined {
    const monitors = [...this.tasks.values()].flatMap(({ taskId, toolUseId }) =>
      toolUseId !== undefined && this.monitorCalls.has(toolUseId)
        ? [{ taskId, toolUseId }]
        : [],
    );
    if (monitors.length === 0) return undefined;
    return monitors.length === 1
      ? { ...monitors[0], event: true }
      : { event: true };
  }

  live(): boolean {
    return this.tasks.size > 0 || this.jobs.size > 0;
  }

  background(): boolean {
    return this.jobs.size > 0 || this.listed().length > 0;
  }

  blocksClose(): boolean {
    return this.listed().some((task) => isCloseBlockingTaskType(task.taskType));
  }

  listed(): ClaudeLiveTask[] {
    return [...this.tasks.values()].filter((task) => task.background);
  }

  outputOf(
    taskId: string,
  ): { readonly outputFile: string; readonly live: boolean } | undefined {
    const outputFile = this.outputs.get(taskId);
    return outputFile === undefined
      ? undefined
      : { outputFile, live: this.tasks.has(taskId) };
  }

  stateOf(taskId: string): 'running' | 'ended' | undefined {
    if (this.tasks.has(taskId)) return 'running';
    return this.ended.has(taskId) ? 'ended' : undefined;
  }

  endedInForeground(taskId: string): boolean {
    return this.ended.get(taskId)?.inForeground === true;
  }
}

export interface KeptClaudeAuthStatus {
  readonly authenticated: boolean;
  readonly accountEmail?: string | null;
  readonly accountLabel?: string | null;
  readonly accountKind?: string | null;
  readonly userSuppliedCredential?: boolean;
}

function accountOf(
  status: KeptClaudeAuthStatus | null | undefined,
): string | undefined {
  if (!status?.authenticated) return undefined;
  return JSON.stringify([
    status.accountEmail ?? null,
    status.accountLabel ?? null,
    status.accountKind ?? null,
    status.userSuppliedCredential === true,
  ]);
}

export function confirmedAccount(
  status: KeptClaudeAuthStatus | null | undefined,
): string | null | undefined {
  if (status === undefined || status === null) return undefined;
  return accountOf(status) ?? null;
}

type ClaudeAuthRead = KeptClaudeAuthStatus | null | undefined;

let authSource: ((claudeFolder?: string) => ClaudeAuthRead) | undefined;

export function registerDaemonClaudeAuthSource(
  source: (claudeFolder?: string) => ClaudeAuthRead,
): () => void {
  authSource = source;
  return () => {
    if (authSource === source) authSource = undefined;
  };
}

export function daemonClaudeAccount(
  claudeFolder?: string,
): string | null | undefined {
  return confirmedAccount(authSource?.(claudeFolder));
}

export function daemonClaudeAccountNow(
  claudeFolder?: string,
): string | undefined {
  return accountOf(authSource?.(claudeFolder));
}

const rank = (mode: WorkerAgentApprovalMode): number =>
  WORKER_AGENT_APPROVAL_MODES.indexOf(mode);

const sizeOf = (payload: unknown): number => {
  try {
    return JSON.stringify(payload)?.length ?? 0;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

interface Wake {
  readonly providerTurnId: string;
  readonly answersInput: boolean;
  readonly cause?: SpawnedBy;
  nextCause?: SpawnedBy;
  readonly frames: Array<{ payload: unknown; terminal: boolean }>;
  bytes: number;
  overflowed: boolean;
  end?: Record<string, unknown>;
  run?: DaemonChatWakeRun;
  refused: boolean;
  wroteAt: number;
  stopRequested: boolean;
  stopTimer?: ReturnType<typeof setTimeout>;
  readonly held: Promise<boolean>;
  readonly settle: (held: boolean) => void;
}

export type SavedApprovalMode = () => Promise<
  WorkerAgentApprovalMode | undefined
>;

interface Entry {
  phase: 'turn' | 'kept';
  readonly chat: KeptClaudeChat;
  readonly key: string;
  readonly agent: KeptClaudeAgent;
  readonly launchKey: string;
  approvalMode: WorkerAgentApprovalMode;
  modeKnown: boolean;
  modeChanging: boolean;
  savedMode?: SavedApprovalMode;
  proving?: Promise<void>;
  readonly account: string | undefined;
  readonly ownKey?: string;
  readonly leased: boolean;
  readonly remoteSender: boolean;
  afterTurnRunId: string;
  readonly work: ClaudeLiveWork;
  awaitingEnd: boolean;
  lastActivityAt: number;
  tasksAtBind?: ReadonlySet<string>;
  pendingCause?: SpawnedBy;
  pendingAt?: number;
  settings?: DaemonClaudeLiveSettings;
  wake?: Wake;
  readonly waiting: Wake[];
  saving?: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
  ending?: Promise<void>;
  cutOff?: true;
}

function unlessForeground(
  work: ClaudeLiveWork,
  cause: SpawnedBy | undefined,
): SpawnedBy | undefined {
  return cause?.taskId !== undefined && work.endedInForeground(cause.taskId)
    ? undefined
    : cause;
}

function notePendingAnswer(entry: Entry, cause: SpawnedBy): void {
  if (entry.pendingCause && entry.pendingCause.taskId === cause.taskId) {
    entry.pendingCause = { ...entry.pendingCause, ...cause };
    return;
  }
  entry.pendingCause = cause;
  entry.pendingAt = entry.lastActivityAt;
}

function noteNextCause(wake: Wake, cause: SpawnedBy): void {
  if (cause.taskId !== undefined && cause.taskId === wake.cause?.taskId) return;
  wake.nextCause =
    wake.nextCause?.taskId === cause.taskId
      ? { ...wake.nextCause, ...cause }
      : cause;
}

const newestWake = ({ waiting, wake }: Entry): Wake | undefined =>
  waiting.length > 0 ? waiting[waiting.length - 1] : wake;

const waitingBytes = (entry: Entry): number =>
  entry.waiting.reduce(
    (total, { bytes }) => total + bytes,
    entry.wake?.bytes ?? 0,
  );

export type KeptClaudeToolDecision =
  | { readonly allow: true }
  | { readonly allow: false; readonly reason: string };

export interface DaemonClaudeKeptSessionsOptions {
  readonly now?: () => number;
  readonly idleMs?: number;
  readonly maxKept?: number;
  readonly bufferBytes?: number;
  readonly toolWaitMs?: number;
  readonly stopDeadlineMs?: number;
  readonly checkMs?: number;
  readonly answerWaitMs?: number;
  readonly outputKeepMs?: number;
  readonly retryMs?: number;
  readonly retryLimitMs?: number;
  readonly hold?: (
    request: DaemonChatWakeRequest,
  ) => Promise<DaemonChatWakeHold>;
  readonly notice?: (
    request: Pick<DaemonChatWakeRequest, 'scope' | 'chatId'>,
    text: string,
  ) => Promise<boolean>;
  readonly auth?: (claudeFolder?: string) => ClaudeAuthRead;
  readonly ownKey?: DaemonClaudeOwnKeySource;
  readonly onError?: (error: unknown, context: string) => void;
}

export interface DaemonClaudeKeptSessions {
  keep(
    chat: KeptClaudeChat,
    agent: KeptClaudeAgent,
    facts: {
      readonly afterTurnRunId: string;
      readonly unaccepted?: boolean;
      readonly launchKey: string;
      readonly approvalMode: WorkerAgentApprovalMode | undefined;
      readonly savedMode?: SavedApprovalMode;
      readonly work: ClaudeLiveWork;
      readonly stopped?: boolean;
      readonly remoteSender?: boolean;
      readonly account?: string;
      readonly ownKey?: string;
      readonly leased?: boolean;
      readonly settings?: DaemonClaudeLiveSettings;
    },
  ): void;
  acceptReuse(chat: KeptClaudeChat, agent: KeptClaudeAgent): void;
  observe(chat: KeptClaudeChat, data: unknown): void;
  event(chat: KeptClaudeChat, data: unknown): void;
  hasLiveWork(chat: KeptClaudeChat): boolean;
  keepsEarlierWork(chat: KeptClaudeChat, turnRunId: string): boolean;
  wakeRunning(chat: KeptClaudeChat): boolean;
  opensInputAnswer(chat: KeptClaudeChat): boolean;
  isKept(chat: KeptClaudeChat): boolean;
  take(
    chat: KeptClaudeChat,
    launchKey: string,
  ): Promise<KeptClaudeAgent | undefined>;
  toolCheck(
    chat: KeptClaudeChat,
    kind: 'hook' | 'ask',
  ): Promise<KeptClaudeToolDecision>;
  lowerApproval(
    chat: KeptClaudeChat,
    mode: WorkerAgentApprovalMode,
  ): Promise<void>;
  end(chat: KeptClaudeChat, reason?: DaemonClaudeKeptEndReason): Promise<void>;
  busyChats(scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }): Array<{
    readonly chatId: string;
    readonly liveTaskCount: number;
    readonly wakeRunning: boolean;
    readonly answerPending: boolean;
    readonly blocksClose: boolean;
  }>;
  hasKeptWork(): boolean;
  endKept(reason: DaemonClaudeKeptEndReason): void;
  endWhere(
    ends: (chat: KeptClaudeChat, working: boolean) => boolean,
  ): Promise<void>;
  closeHolds(inScope: (chat: KeptClaudeChat) => boolean): Array<{
    readonly chatId: string;
    readonly blocksClose: boolean;
    readonly answering: boolean;
  }>;
  releaseIdle(): number;
  begin(
    chat: KeptClaudeChat,
    agent: KeptClaudeAgent,
    facts: {
      readonly work: ClaudeLiveWork;
      readonly account?: string;
      readonly ownKey?: string;
      readonly leased?: boolean;
      readonly settings?: DaemonClaudeLiveSettings;
    },
  ): void;
  endOther(
    chat: KeptClaudeChat,
    agent: KeptClaudeAgent | undefined,
    reason: DaemonClaudeKeptEndReason,
  ): Promise<void>;
  release(chat: KeptClaudeChat, agent: KeptClaudeAgent): void;
  holds(chat: KeptClaudeChat): boolean;
  stopTask(
    chat: KeptClaudeChat,
    taskId: string,
  ): Promise<CoreActivityBgProcessStopOutcome>;
  snapshot(scope: {
    readonly projectId: string;
    readonly worktreeId: string;
  }): Record<string, CoreActivityLiveBgTasksChatState>;
  taskState(
    chat: KeptClaudeChat,
    taskId: string,
  ): 'running' | 'ended' | undefined;
  liveItems(): CoreActivityLiveBgTasksChangesItem[];
  recordedOutput(
    chat: KeptClaudeChat,
    taskId: string,
  ): { readonly outputFile: string; readonly live: boolean } | null;
  liveSettings(chat: KeptClaudeChat): DaemonClaudeLiveSettings | undefined;
  onBusyChange(
    listener: (chat: KeptClaudeChat, busy: boolean) => void,
  ): () => void;
  onRunningChange(
    listener: (chat: KeptClaudeChat, running: boolean) => void,
  ): () => void;
  isOwnAgent(chat: KeptClaudeChat, agent: KeptClaudeAgent | undefined): boolean;
  planLiveRun(
    chat: KeptClaudeChat,
    messageId: string,
    attemptRef: string,
  ): void;
  takeLiveRun(
    chat: KeptClaudeChat,
    messageId: string,
    attemptRef: string,
  ): boolean;
  dropLiveRun(chat: KeptClaudeChat, messageId: string): void;
  markLiveRun(turnRunId: string): void;
  isLiveRun(turnRunId: string): boolean;
  onChange(
    listener: (
      chat: KeptClaudeChat,
      state: CoreActivityLiveBgTasksChatState,
    ) => void,
  ): () => void;
  close(): Promise<void>;
  size(): number;
}

export const DAEMON_CLAUDE_MORE_TASKS_ID = CORE_ACTIVITY_LIVE_BG_TASKS_MORE_ID;

export function wireTasks(work: ClaudeLiveWork): CoreActivityLiveBgTask[] {
  const listed = work.listed().map((task): CoreActivityLiveBgTask => ({
    taskId: task.taskId,
    ...(task.toolUseId !== undefined && { toolUseId: task.toolUseId }),
    ...(task.description !== undefined && {
      description: task.description,
    }),
    ...(task.taskType !== undefined && { taskType: task.taskType }),
    isBackgrounded: true,
    status: task.status,
    ...(task.phase !== undefined && { phase: task.phase }),
    ...(task.summary !== undefined && { summary: task.summary }),
  }));
  return capLiveBgTasks(listed);
}

export function createDaemonClaudeKeptSessions(
  options: DaemonClaudeKeptSessionsOptions = {},
): DaemonClaudeKeptSessions {
  const now = options.now ?? Date.now;
  const idleMs = options.idleMs ?? DAEMON_CLAUDE_KEPT_IDLE_MS;
  const maxKept = options.maxKept ?? DAEMON_CLAUDE_KEPT_MAX;
  const bufferBytes = options.bufferBytes ?? DAEMON_CLAUDE_WAKE_BUFFER_BYTES;
  const toolWaitMs = options.toolWaitMs ?? DAEMON_CLAUDE_WAKE_TOOL_WAIT_MS;
  const stopDeadlineMs =
    options.stopDeadlineMs ?? DAEMON_CLAUDE_WAKE_STOP_DEADLINE_MS;
  const checkMs = options.checkMs ?? DAEMON_CLAUDE_KEPT_CHECK_MS;
  const answerWaitMs =
    options.answerWaitMs ?? DAEMON_CLAUDE_KEPT_ANSWER_WAIT_MS;
  const outputKeepMs =
    options.outputKeepMs ?? DAEMON_CLAUDE_TASK_OUTPUT_KEEP_MS;
  const retryMs = options.retryMs ?? DAEMON_CHAT_WAKE_SETTLE_RETRY_MS;
  const retryLimitMs = options.retryLimitMs ?? DAEMON_CHAT_WAKE_SETTLE_LIMIT_MS;
  const hold =
    options.hold ??
    ((request: DaemonChatWakeRequest): Promise<DaemonChatWakeHold> =>
      holdDaemonChatWake(request));
  const notice = options.notice ?? noticeDaemonChatWake;
  const auth =
    options.auth ??
    ((claudeFolder?: string): ClaudeAuthRead => authSource?.(claudeFolder));
  const ownKey = options.ownKey ?? daemonClaudeOwnKey;
  const entries = new Map<string, Entry>();
  const spawnAccounts = new WeakMap<KeptClaudeAgent, string | undefined>();
  const keyOf = ({ projectId, worktreeId, chatId }: KeptClaudeChat): string =>
    JSON.stringify([projectId, worktreeId, chatId]);
  const report = (error: unknown, context: string): void => {
    try {
      options.onError?.(error, context);
    } catch {}
  };
  const target = (entry: Entry): DaemonChatWakeRequest['scope'] => ({
    projectId: entry.chat.projectId,
    worktreeId: entry.chat.worktreeId,
  });
  const tell = (entry: Entry, text: string): void => {
    void notice({ scope: target(entry), chatId: entry.chat.chatId }, text)
      .then((shown) => {
        if (!shown) report(new Error(text), 'kept-claude:notice-unshown');
      })
      .catch((error: unknown) => report(error, 'kept-claude:notice'));
  };
  const alive = (entry: Entry): boolean => entry.agent.isAlive?.() !== false;
  const liveWork = (entry: Entry): boolean => alive(entry) && entry.work.live();
  const answerPending = (entry: Entry): boolean =>
    entry.pendingCause !== undefined &&
    alive(entry) &&
    now() - (entry.pendingAt ?? 0) < answerWaitMs;
  const busyNow = (entry: Entry): boolean =>
    liveWork(entry) || entry.wake !== undefined || answerPending(entry);
  const runningNow = (entry: Entry): boolean =>
    entry.phase === 'kept' &&
    ((alive(entry) && entry.work.tasks.size > 0) ||
      entry.wake !== undefined ||
      answerPending(entry));
  const payerChanged = (entry: Entry): boolean => {
    if (entry.leased) return false;
    if (entry.ownKey !== undefined) {
      const key = ownKey.read(entry.chat.projectId);
      return key !== undefined && key !== entry.ownKey;
    }
    const status = auth(entry.settings?.claudeFolder);
    if (status === undefined || status === null) return false;
    const account = accountOf(status);
    return account === undefined || account !== entry.account;
  };
  const payerKnown = (entry: Entry): boolean => {
    if (entry.ownKey !== undefined)
      return ownKey.read(entry.chat.projectId) !== undefined;
    const status = auth(entry.settings?.claudeFolder);
    return (
      status !== undefined && status !== null && entry.account !== undefined
    );
  };
  const refreshOwnKey = (): Promise<void> =>
    ownKey
      .refresh()
      .catch((error: unknown) => report(error, 'kept-claude:own-key'));

  const listeners = new Set<
    (chat: KeptClaudeChat, state: CoreActivityLiveBgTasksChatState) => void
  >();
  const stateOf = (
    entry: Entry | undefined,
  ): CoreActivityLiveBgTasksChatState =>
    entry && !entry.ending && entry.agent.isAlive?.() !== false
      ? { sessionActive: true, liveTasks: wireTasks(entry.work) }
      : { sessionActive: false, liveTasks: [] };
  const retired = new Map<
    string,
    { readonly work: ClaudeLiveWork; readonly until: number }
  >();
  const retire = (entry: Entry): void => {
    retired.delete(entry.key);
    retired.set(entry.key, { work: entry.work, until: now() + outputKeepMs });
    while (retired.size > DAEMON_CLAUDE_TASK_OUTPUT_KEEP_CHATS) {
      const oldest = retired.keys().next();
      if (oldest.done) break;
      retired.delete(oldest.value);
    }
  };
  const retiredWork = (key: string): ClaudeLiveWork | undefined => {
    const kept = retired.get(key);
    if (!kept) return undefined;
    if (kept.until > now()) return kept.work;
    retired.delete(key);
    return undefined;
  };
  const plannedLiveRuns = new Map<
    string,
    {
      readonly attemptRef: string;
      readonly until: number;
      readonly settings: string;
    }
  >();
  const liveRuns = new Set<string>();
  const remember = (set: Set<string>, key: string): void => {
    set.delete(key);
    set.add(key);
    while (set.size > LIVE_RUNS_KEPT) {
      const oldest = set.values().next();
      if (oldest.done) break;
      set.delete(oldest.value);
    }
  };
  const lastBusy = new Map<string, boolean>();
  const busyListeners = new Set<
    (chat: KeptClaudeChat, busy: boolean) => void
  >();
  const lastRunning = new Set<string>();
  const runningListeners = new Set<
    (chat: KeptClaudeChat, running: boolean) => void
  >();
  const checkRunning = (chat: KeptClaudeChat): void => {
    const key = keyOf(chat);
    const entry = entries.get(key);
    const running = entry !== undefined && !entry.ending && runningNow(entry);
    if (lastRunning.has(key) === running) return;
    if (running) lastRunning.add(key);
    else lastRunning.delete(key);
    for (const listener of [...runningListeners])
      try {
        listener(chat, running);
      } catch (error) {
        report(error, 'kept-claude:running-listener');
      }
  };
  const checkBusy = (chat: KeptClaudeChat): void => {
    checkRunning(chat);
    const key = keyOf(chat);
    const entry = entries.get(key);
    const busy = entry !== undefined && !entry.ending && busyNow(entry);
    if ((lastBusy.get(key) ?? false) === busy) return;
    if (busy) lastBusy.set(key, true);
    else lastBusy.delete(key);
    for (const listener of [...busyListeners])
      try {
        listener(chat, busy);
      } catch (error) {
        report(error, 'kept-claude:busy-listener');
      }
  };
  const notify = (chat: KeptClaudeChat): void => {
    checkBusy(chat);
    const state = stateOf(entries.get(keyOf(chat)));
    for (const listener of [...listeners])
      try {
        listener(chat, state);
      } catch (error) {
        report(error, 'kept-claude:change-listener');
      }
  };

  const endEntry = (
    entry: Entry,
    reason?: DaemonClaudeKeptEndReason,
  ): Promise<void> => {
    if (entry.ending) return entry.ending;
    if (reason === 'lease') entry.cutOff = true;
    if (reason && busyNow(entry))
      tell(entry, daemonClaudeKeptEndedNotice(reason));
    clearTimeout(entry.timer);
    if (entries.get(entry.key) === entry) {
      entries.delete(entry.key);
      retire(entry);
      notify(entry.chat);
    }
    const wake = entry.wake;
    if (wake?.run || wake?.refused) entry.wake = undefined;
    if (wake) clearTimeout(wake.stopTimer);
    entry.ending = (async (): Promise<void> => {
      if (wake?.run)
        await wake.run
          .end(
            wake.stopRequested ? 'cancelled' : 'interrupted',
            entry.cutOff === true,
          )
          .catch((error: unknown) => {
            report(error, 'kept-claude:wake-end');
          });
      try {
        await entry.agent.destroy();
      } catch (error) {
        report(error, 'kept-claude:destroy');
      }
    })();
    return entry.ending;
  };

  const stopWake = (entry: Entry, wake: Wake): void => {
    wake.stopRequested = true;
    clearTimeout(wake.stopTimer);
    wake.stopTimer = setTimeout(() => {
      if (entry.wake === wake)
        void endEntry(
          entry,
          wake.refused && liveWork(entry) ? 'no-answer' : undefined,
        );
    }, stopDeadlineMs);
    wake.stopTimer.unref?.();
    void entry.agent
      .interrupt()
      .catch((error: unknown) => report(error, 'kept-claude:stop'));
  };

  const armIdle = (entry: Entry): void => {
    clearTimeout(entry.timer);
    checkBusy(entry.chat);
    if (entry.ending) return;
    const busy = busyNow(entry);
    const idleLeft = entry.lastActivityAt + idleMs - now();
    const delay = busy ? checkMs : Math.min(checkMs, idleLeft);
    entry.timer = setTimeout(
      () => {
        if (entries.get(entry.key) !== entry) return;
        if (!alive(entry)) {
          void endEntry(entry);
          return;
        }
        if (entry.ownKey !== undefined) void refreshOwnKey();
        if (payerChanged(entry)) {
          void endEntry(entry, 'account');
          return;
        }
        const { wake } = entry;
        if (
          wake?.refused &&
          !wake.stopRequested &&
          now() - wake.wroteAt >= answerWaitMs
        )
          stopWake(entry, wake);
        if (busyNow(entry)) {
          entry.lastActivityAt = now();
          armIdle(entry);
        } else if (now() - entry.lastActivityAt >= idleMs) void endEntry(entry);
        else armIdle(entry);
      },
      Math.max(0, delay),
    );
    entry.timer.unref?.();
  };

  const outcomeOf = (
    wake: Wake,
    data: Record<string, unknown>,
  ): ChatTurnRunOutcome =>
    wake.stopRequested
      ? ('cancelled' as const)
      : data.type === 'result' &&
          data.subtype === 'success' &&
          data.is_error !== true
        ? ('completed' as const)
        : ('failed' as const);

  const leaveWake = (entry: Entry, wake: Wake): void => {
    if (entry.wake !== wake) return;
    entry.wake = entry.waiting.shift();
    if (entry.wake) askWake(entry, entry.wake);
    else if (wake.nextCause) notePendingAnswer(entry, wake.nextCause);
  };

  const finishWake = (
    entry: Entry,
    wake: Wake,
    run: DaemonChatWakeRun,
    outcome: ChatTurnRunOutcome,
  ): void => {
    clearTimeout(wake.stopTimer);
    entry.afterTurnRunId = run.turnRunId;
    const saving: Promise<void> = run
      .end(outcome, entry.cutOff === true)
      .catch((error: unknown) => report(error, 'kept-claude:wake-end'))
      .then(() => {
        if (entry.saving === saving) entry.saving = undefined;
      });
    entry.saving = saving;
    leaveWake(entry, wake);
    armIdle(entry);
  };

  const write = (entry: Entry, wake: Wake, data: unknown): void => {
    const end = rootEndOf(data);
    const payload = withoutMessageTag(data);
    if (wake.run) {
      wake.run.frame(payload, end !== undefined);
      if (end) finishWake(entry, wake, wake.run, outcomeOf(wake, end));
      return;
    }
    if (wake.refused) {
      if (isRootAnswer(data)) wake.wroteAt = now();
      if (end && entry.wake === wake) {
        clearTimeout(wake.stopTimer);
        leaveWake(entry, wake);
        armIdle(entry);
      }
      return;
    }
    wake.end = end;
    if (wake.overflowed) return;
    const size = sizeOf(data);
    if (waitingBytes(entry) + size <= bufferBytes) {
      wake.bytes += size;
      wake.frames.push({ payload, terminal: end !== undefined });
      return;
    }
    wake.overflowed = true;
    tell(entry, DAEMON_CHAT_WAKE_PART_NOT_SAVED);
  };

  const holdWithRetry = async (
    entry: Entry,
    wake: Wake,
  ): Promise<DaemonChatWakeHold> => {
    if (entry.saving) await entry.saving;
    const request: DaemonChatWakeRequest = {
      scope: target(entry),
      chatId: entry.chat.chatId,
      afterTurnRunId: entry.afterTurnRunId,
      providerTurnId: wake.providerTurnId,
      ...(wake.cause && { cause: wake.cause }),
    };
    const started = now();
    for (;;) {
      const answer = await hold(request).catch((): DaemonChatWakeHold => ({
        refused: 'host_unavailable',
      }));
      if (
        'held' in answer ||
        (answer.refused !== 'wake_busy' &&
          answer.refused !== 'wake_stop_settling') ||
        now() - started >= retryLimitMs ||
        entry.ending ||
        entries.get(entry.key) !== entry
      )
        return answer;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, retryMs).unref?.();
      });
    }
  };

  const askWake = (entry: Entry, wake: Wake): void => {
    void holdWithRetry(entry, wake).then((answer) => {
      const frames = wake.frames.splice(0);
      wake.bytes = 0;
      if ('held' in answer) {
        const run = answer.held;
        const over =
          entry.ending !== undefined || entries.get(entry.key) !== entry;
        wake.run = run;
        if (!over) run.onStop(() => stopWake(entry, wake));
        wake.settle(!over);
        for (const { payload, terminal } of frames)
          run.frame(payload, terminal);
        if (wake.end) finishWake(entry, wake, run, outcomeOf(wake, wake.end));
        else if (over) finishWake(entry, wake, run, 'interrupted');
        return;
      }
      wake.refused = true;
      wake.wroteAt = now();
      wake.settle(false);
      report(
        new Error(`A wake was refused: ${answer.refused}.`),
        'kept-claude:wake-refused',
      );
      if (answer.refused === 'wake_stopped')
        void entry.agent
          .interrupt()
          .catch((error: unknown) => report(error, 'kept-claude:stop'));
      else if (answer.refused !== 'wake_chat_closed')
        tell(
          entry,
          wake.answersInput
            ? DAEMON_CHAT_LATE_ANSWER_NOT_SAVED
            : answer.refused === 'wake_busy'
              ? DAEMON_CHAT_WAKE_NOT_SAVED_BUSY
              : DAEMON_CHAT_WAKE_NOT_SAVED,
        );
      if (wake.end) {
        leaveWake(entry, wake);
        armIdle(entry);
      }
    });
  };

  const startWake = (entry: Entry, first: unknown): void => {
    let settle: (held: boolean) => void = () => undefined;
    const held = new Promise<boolean>((resolve) => {
      settle = resolve;
    });
    const before = newestWake(entry);
    const cause =
      (before ? before.nextCause : entry.pendingCause) ??
      entry.work.eventCause();
    const wake: Wake = {
      providerTurnId: randomUUID(),
      answersInput: isInputPickup(first),
      ...(cause && { cause }),
      frames: [],
      bytes: 0,
      overflowed: false,
      refused: false,
      wroteAt: now(),
      stopRequested: false,
      held,
      settle,
    };
    entry.pendingCause = undefined;
    entry.pendingAt = undefined;
    if (before) entry.waiting.push(wake);
    else entry.wake = wake;
    armIdle(entry);
    write(entry, wake, first);
    if (!before) askWake(entry, wake);
  };

  const lower = async (
    entry: Entry,
    mode: WorkerAgentApprovalMode,
  ): Promise<void> => {
    if (entry.approvalMode === 'full-access') {
      await endEntry(
        entry,
        entry.modeKnown ? 'full-access' : 'approval-unknown',
      );
      return;
    }
    entry.modeChanging = true;
    try {
      await entry.agent.setApprovalMode(mode);
      entry.approvalMode = mode;
    } catch (error) {
      report(error, 'kept-claude:approval');
      if (entries.get(entry.key) === entry)
        await endEntry(entry, 'approval-unknown');
    } finally {
      entry.modeChanging = false;
    }
  };

  const proveMode = (entry: Entry, read: SavedApprovalMode): Promise<void> =>
    (entry.proving ??= (async (): Promise<void> => {
      try {
        const saved = await Promise.resolve().then(read);
        if (
          saved === undefined ||
          entry.ending ||
          entry.phase !== 'kept' ||
          entries.get(entry.key) !== entry
        )
          return;
        if (rank(saved) < rank(entry.approvalMode)) await lower(entry, saved);
        entry.savedMode = undefined;
      } catch (error) {
        report(error, 'kept-claude:saved-mode');
      } finally {
        entry.proving = undefined;
      }
    })());

  const withinToolWait = async (wait: Promise<boolean>): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), toolWaitMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([wait, limit]);
    } finally {
      clearTimeout(timer);
    }
  };

  const sessionDecision = (
    entry: Entry,
    kind: 'hook' | 'ask',
  ): KeptClaudeToolDecision => {
    if (payerChanged(entry)) {
      void endEntry(entry, 'account');
      return { allow: false, reason: DAEMON_CLAUDE_KEPT_SIGNED_OUT };
    }
    if (!entry.leased && !payerKnown(entry))
      return { allow: false, reason: DAEMON_CLAUDE_KEPT_SIGNED_OUT };
    if (!entry.modeKnown || entry.modeChanging || entry.savedMode)
      return { allow: false, reason: DAEMON_CLAUDE_KEPT_MODE_UNKNOWN };
    if (entry.remoteSender)
      return { allow: false, reason: DAEMON_CLAUDE_KEPT_REMOTE };
    if (kind === 'ask' && entry.approvalMode !== 'full-access')
      return { allow: false, reason: DAEMON_CLAUDE_KEPT_ASKS };
    return { allow: true };
  };

  return {
    keep: (chat, agent, facts) => {
      const key = keyOf(chat);
      const previous = entries.get(key);
      if (previous && previous.agent !== agent) void endEntry(previous);
      if (previous?.agent === agent) clearTimeout(previous.timer);
      const prior =
        facts.unaccepted && previous?.agent === agent ? previous : undefined;
      const account =
        'account' in facts
          ? facts.account
          : spawnAccounts.has(agent)
            ? spawnAccounts.get(agent)
            : accountOf(auth());
      spawnAccounts.set(agent, account);
      const entry: Entry = {
        phase: 'kept',
        chat,
        key,
        agent,
        launchKey: facts.launchKey,
        approvalMode: facts.approvalMode ?? 'full-access',
        modeKnown: facts.approvalMode !== undefined,
        modeChanging: false,
        savedMode: facts.savedMode ?? prior?.savedMode,
        account,
        ownKey: facts.ownKey,
        leased:
          facts.leased ??
          (previous?.agent === agent && previous.leased === true),
        remoteSender: facts.remoteSender === true,
        afterTurnRunId: prior?.afterTurnRunId || facts.afterTurnRunId,
        ...(prior &&
          answerPending(prior) && {
            pendingCause: prior.pendingCause,
            pendingAt: prior.pendingAt,
          }),
        work: facts.work,
        awaitingEnd: facts.stopped === true,
        waiting: [],
        lastActivityAt: now(),
        ...((facts.settings ??
          (previous?.agent === agent ? previous.settings : undefined)) && {
          settings:
            facts.settings ??
            (previous?.agent === agent ? previous.settings : undefined),
        }),
      };
      entries.set(key, entry);
      const keptCount = (): number =>
        [...entries.values()].filter(({ phase }) => phase === 'kept').length;
      if (keptCount() > maxKept) {
        const idle = [...entries.values()]
          .filter(
            (candidate) =>
              candidate !== entry &&
              candidate.phase === 'kept' &&
              !busyNow(candidate),
          )
          .sort((a, b) => a.lastActivityAt - b.lastActivityAt);
        for (const candidate of idle) {
          if (keptCount() <= maxKept) break;
          void endEntry(candidate);
        }
      }
      armIdle(entry);
      if (entry.savedMode) void proveMode(entry, entry.savedMode);
    },
    acceptReuse: (chat, agent) => {
      const entry = entries.get(keyOf(chat));
      if (
        entry?.agent !== agent ||
        (!entry.tasksAtBind && !entry.pendingCause?.scheduled)
      )
        return;
      entry.tasksAtBind = undefined;
      entry.pendingCause = undefined;
      entry.pendingAt = undefined;
      checkBusy(chat);
    },
    observe: (chat, data) => {
      const entry = entries.get(keyOf(chat));
      if (!entry) return;
      entry.lastActivityAt = now();
      const changed = entry.work.observe(data);
      if (entry.tasksAtBind && isRecord(data) && data.ambient !== true) {
        const cause = unlessForeground(
          entry.work,
          wakeCause(data) ?? endedTask(data),
        );
        if (cause?.taskId !== undefined && entry.tasksAtBind.has(cause.taskId))
          notePendingAnswer(entry, cause);
      }
      if (changed) notify(chat);
      else checkBusy(chat);
    },
    event: (chat, data) => {
      const entry = entries.get(keyOf(chat));
      if (!entry || entry.ending) return;
      entry.lastActivityAt = now();
      const updated = endedTask(data);
      const ended =
        updated && entry.work.stateOf(updated.taskId) === 'running'
          ? updated
          : undefined;
      const changed = entry.work.observe(data);
      const between = entry.phase === 'kept' && !entry.awaitingEnd;
      const scheduled =
        between && startedCommand(data) ? entry.work.fired() : undefined;
      const cause = between
        ? (scheduled ?? unlessForeground(entry.work, wakeCause(data) ?? ended))
        : undefined;
      if (entry.pendingCause?.scheduled && isRootEnd(data)) {
        entry.pendingCause = undefined;
        entry.pendingAt = undefined;
      }
      const newest = newestWake(entry);
      if (newest?.end && newest.nextCause?.scheduled && isRootEnd(data))
        newest.nextCause = undefined;
      if (cause && newest) noteNextCause(newest, cause);
      else if (cause) notePendingAnswer(entry, cause);
      if (changed) notify(chat);
      else checkBusy(chat);
      if (entry.phase !== 'kept') return;
      if (entry.awaitingEnd) {
        if (isRootEnd(data)) entry.awaitingEnd = false;
        return;
      }
      if (newest && !newest.end) {
        write(entry, newest, data);
        return;
      }
      if (cause) {
        armIdle(entry);
        return;
      }
      if (!isRootContinuation(data) && !isInputPickup(data)) return;
      if (payerChanged(entry)) {
        void endEntry(entry, 'account');
        return;
      }
      startWake(entry, data);
    },
    hasLiveWork: (chat) => {
      const entry = entries.get(keyOf(chat));
      return entry !== undefined && busyNow(entry);
    },
    keepsEarlierWork: (chat, turnRunId) => {
      const entry = entries.get(keyOf(chat));
      return (
        entry?.phase === 'kept' &&
        entry.afterTurnRunId !== turnRunId &&
        entry.agent.isAlive?.() !== false &&
        busyNow(entry)
      );
    },
    wakeRunning: (chat) => entries.get(keyOf(chat))?.wake !== undefined,
    opensInputAnswer: (chat) => {
      const wake = entries.get(keyOf(chat))?.wake;
      return wake?.answersInput === true && !wake.run && !wake.refused;
    },
    isKept: (chat) => entries.get(keyOf(chat))?.phase === 'kept',
    take: async (chat, launchKey) => {
      const entry = entries.get(keyOf(chat));
      if (!entry || entry.phase !== 'kept') return undefined;
      if (entry.wake !== undefined) return undefined;
      if (entry.launchKey === launchKey) {
        clearTimeout(entry.timer);
        entry.phase = 'turn';
        return entry.agent;
      }
      await endEntry(entry, 'new-session');
      return undefined;
    },
    toolCheck: async (chat, kind) => {
      const entry = entries.get(keyOf(chat));
      if (!entry || entry.ending || entry.phase !== 'kept' || !alive(entry))
        return { allow: false, reason: DAEMON_CLAUDE_KEPT_NO_SESSION };
      const wake = newestWake(entry);
      if (wake && !wake.run && !wake.refused) {
        if (!(await withinToolWait(wake.held)))
          return { allow: false, reason: DAEMON_CLAUDE_KEPT_WAKE_NOT_HELD };
      } else if (wake?.refused)
        return { allow: false, reason: DAEMON_CLAUDE_KEPT_WAKE_NOT_HELD };
      if (entry.savedMode)
        await withinToolWait(
          proveMode(entry, entry.savedMode).then(() => true),
        );
      if (entry.ownKey !== undefined)
        await withinToolWait(refreshOwnKey().then(() => true));
      if (entry.ending || entries.get(entry.key) !== entry || !alive(entry))
        return { allow: false, reason: DAEMON_CLAUDE_KEPT_NO_SESSION };
      return sessionDecision(entry, kind);
    },
    lowerApproval: async (chat, mode) => {
      const entry = entries.get(keyOf(chat));
      if (
        !entry ||
        entry.phase !== 'kept' ||
        rank(mode) >= rank(entry.approvalMode)
      )
        return;
      await lower(entry, mode);
    },
    end: async (chat, reason) => {
      const entry = entries.get(keyOf(chat));
      if (entry) await endEntry(entry, reason);
    },
    hasKeptWork: () => {
      for (const entry of entries.values())
        if (entry.phase === 'kept' && !entry.ending && busyNow(entry))
          return true;
      return false;
    },
    endKept: (reason) => {
      for (const entry of [...entries.values()])
        if (entry.phase === 'kept') void endEntry(entry, reason);
    },
    endWhere: async (ends) => {
      await Promise.all(
        [...entries.values()]
          .filter((entry) =>
            ends(entry.chat, entry.phase === 'turn' || busyNow(entry)),
          )
          .map((entry) => endEntry(entry)),
      );
    },
    busyChats: (scope) =>
      [...entries.values()].flatMap((entry) => {
        if (
          entry.ending ||
          entry.phase !== 'kept' ||
          entry.chat.projectId !== scope.projectId ||
          entry.chat.worktreeId !== scope.worktreeId
        )
          return [];
        if (!alive(entry)) {
          void endEntry(entry);
          return [];
        }
        const wakeRunning = entry.wake !== undefined;
        const pending = answerPending(entry);
        if (!liveWork(entry) && !wakeRunning && !pending) return [];
        return [
          {
            chatId: entry.chat.chatId,
            liveTaskCount: entry.work.tasks.size,
            wakeRunning,
            answerPending: pending,
            blocksClose: entry.work.blocksClose(),
          },
        ];
      }),
    closeHolds: (inScope) =>
      [...entries.values()].flatMap((entry) => {
        if (entry.ending || !inScope(entry.chat) || !alive(entry)) return [];
        const blocksClose = entry.work.blocksClose();
        const answering =
          entry.phase === 'kept' &&
          (entry.wake !== undefined || answerPending(entry));
        return blocksClose || answering
          ? [{ chatId: entry.chat.chatId, blocksClose, answering }]
          : [];
      }),
    releaseIdle: () => {
      let released = 0;
      for (const entry of [...entries.values()])
        if (entry.phase === 'kept' && !busyNow(entry)) {
          void endEntry(entry);
          released += 1;
        }
      return released;
    },
    begin: (chat, agent, facts) => {
      const key = keyOf(chat);
      const previous = entries.get(key);
      if (previous?.agent === agent && !previous.ending) {
        clearTimeout(previous.timer);
        if (previous.phase === 'kept' && previous.work.tasks.size > 0)
          previous.tasksAtBind = new Set(previous.work.tasks.keys());
        previous.phase = 'turn';
        if (facts.settings) previous.settings = facts.settings;
        return;
      }
      if (previous) void endEntry(previous, 'new-session');
      const account =
        'account' in facts
          ? facts.account
          : spawnAccounts.has(agent)
            ? spawnAccounts.get(agent)
            : accountOf(auth());
      spawnAccounts.set(agent, account);
      entries.set(key, {
        phase: 'turn',
        chat,
        key,
        agent,
        launchKey: '',
        approvalMode: 'full-access',
        modeKnown: false,
        modeChanging: false,
        account,
        ownKey: facts.ownKey,
        leased: facts.leased === true,
        remoteSender: false,
        afterTurnRunId: '',
        work: facts.work,
        awaitingEnd: false,
        waiting: [],
        lastActivityAt: now(),
        ...(facts.settings && { settings: facts.settings }),
      });
      notify(chat);
    },
    endOther: async (chat, agent, reason) => {
      const entry = entries.get(keyOf(chat));
      if (!entry || (agent !== undefined && entry.agent === agent)) return;
      await endEntry(entry, reason);
    },
    release: (chat, agent) => {
      const entry = entries.get(keyOf(chat));
      if (!entry || entry.agent !== agent) return;
      clearTimeout(entry.timer);
      entries.delete(entry.key);
      retire(entry);
      notify(chat);
    },
    holds: (chat) => {
      const entry = entries.get(keyOf(chat));
      return entry !== undefined && !entry.ending;
    },
    liveSettings: (chat) => {
      const entry = entries.get(keyOf(chat));
      return entry && !entry.ending ? entry.settings : undefined;
    },
    isOwnAgent: (chat, agent) =>
      agent !== undefined && entries.get(keyOf(chat))?.agent === agent,
    planLiveRun: (chat, messageId, attemptRef) => {
      const key = JSON.stringify([keyOf(chat), messageId]);
      plannedLiveRuns.delete(key);
      plannedLiveRuns.set(key, {
        attemptRef,
        until: now() + LIVE_RUN_PLAN_MS,
        settings: JSON.stringify(entries.get(keyOf(chat))?.settings ?? null),
      });
      while (plannedLiveRuns.size > LIVE_RUNS_KEPT) {
        const oldest = plannedLiveRuns.keys().next();
        if (oldest.done) break;
        plannedLiveRuns.delete(oldest.value);
      }
    },
    takeLiveRun: (chat, messageId, attemptRef) => {
      const key = JSON.stringify([keyOf(chat), messageId]);
      const plan = plannedLiveRuns.get(key);
      plannedLiveRuns.delete(key);
      const entry = entries.get(keyOf(chat));
      return (
        plan !== undefined &&
        plan.attemptRef === attemptRef &&
        plan.until > now() &&
        entry !== undefined &&
        !entry.ending &&
        plan.settings === JSON.stringify(entry.settings ?? null)
      );
    },
    dropLiveRun: (chat, messageId) => {
      plannedLiveRuns.delete(JSON.stringify([keyOf(chat), messageId]));
    },
    markLiveRun: (turnRunId) => {
      remember(liveRuns, turnRunId);
    },
    isLiveRun: (turnRunId) => liveRuns.has(turnRunId),
    onBusyChange: (listener) => {
      busyListeners.add(listener);
      return () => {
        busyListeners.delete(listener);
      };
    },
    onRunningChange: (listener) => {
      runningListeners.add(listener);
      return () => {
        runningListeners.delete(listener);
      };
    },
    stopTask: async (chat, taskId) => {
      const entry = entries.get(keyOf(chat));
      if (!entry || entry.ending || !alive(entry)) return 'session-ended';
      const state = entry.work.stateOf(taskId);
      if (state === 'ended') return 'already-finished';
      if (state === undefined)
        throw new CanopyOperationError({
          kind: 'not_found',
          message: "This chat's Claude session here doesn't run that task.",
          retry: { kind: 'never' },
        });
      if (!entry.agent.stopTask)
        throw new CanopyOperationError({
          kind: 'failed_precondition',
          message: "This chat's Claude session can't stop a single task.",
          retry: { kind: 'never' },
        });
      const outcome = await entry.agent.stopTask(taskId);
      if (outcome === 'already-finished') {
        if (entry.work.finish(taskId)) notify(chat);
        else checkBusy(chat);
      }
      return outcome;
    },
    snapshot: (scope) => {
      const chats: Record<string, CoreActivityLiveBgTasksChatState> = {};
      for (const entry of entries.values()) {
        if (
          entry.ending ||
          entry.chat.projectId !== scope.projectId ||
          entry.chat.worktreeId !== scope.worktreeId ||
          !alive(entry)
        )
          continue;
        chats[entry.chat.chatId] = stateOf(entry);
      }
      return chats;
    },
    taskState: (chat, taskId) => {
      const entry = entries.get(keyOf(chat));
      const own =
        entry && !entry.ending ? entry.work.stateOf(taskId) : undefined;
      if (own) return own;
      return retiredWork(keyOf(chat))?.stateOf(taskId) ? 'ended' : undefined;
    },
    liveItems: () =>
      [...entries.values()]
        .filter((entry) => !entry.ending && alive(entry))
        .map((entry) => ({ ...entry.chat, ...stateOf(entry) })),
    recordedOutput: (chat, taskId) => {
      const key = keyOf(chat);
      const recorded =
        entries.get(key)?.work.outputOf(taskId) ??
        retiredWork(key)?.outputOf(taskId);
      if (!recorded) return null;
      return entries.has(key) ? recorded : { ...recorded, live: false };
    },
    onChange: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close: async () => {
      await Promise.all([
        ...[...entries.values()].map((entry) => {
          entry.cutOff = true;
          return endEntry(entry);
        }),
        endDaemonPromptSuggestionWaits(),
      ]);
    },
    size: () => entries.size,
  };
}

let shared: DaemonClaudeKeptSessions | undefined;

export function daemonClaudeKeptSessions(): DaemonClaudeKeptSessions {
  if (!shared) {
    const sessions = createDaemonClaudeKeptSessions();
    registerDaemonAgentSessionEnder((ends) => sessions.endWhere(ends));
    shared = sessions;
  }
  return shared;
}

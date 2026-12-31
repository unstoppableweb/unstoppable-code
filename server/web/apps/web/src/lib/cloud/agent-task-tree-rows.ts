import type { RemoteControlChatPart } from '@canopy/protocol/remote-control/shell';
import {
  AGENT_TASK_FOLD_MAX_TASKS,
  agentTaskFoldFromHistory,
  applyAgentTaskTurnIdentity,
  applyAgentTaskUpsert,
  EMPTY_AGENT_TASK_FOLD,
  projectAgentParts,
  type AgentTaskFoldState,
} from './agent-task-fold';
import type {
  CloudAgentTask,
  CloudAgentTaskError,
  CloudCoreMessage,
  CloudCoreToolActivity,
  CloudCoreToolCall,
} from './core-wire';

export interface AgentTaskRowPart {
  readonly taskIds: readonly string[];
  readonly parentToolUseId: string | null;
  readonly part: RemoteControlChatPart;
}

function isCodexSpawn(task: CloudAgentTask): boolean {
  return task.harness === 'CODEX';
}

function spawnId(task: CloudAgentTask): string | null {
  return (
    task.spawnToolCallId ?? task.native.toolUseId ?? task.native.callId ?? null
  );
}

function spawnGroups(
  tasks: readonly CloudAgentTask[],
): readonly (readonly CloudAgentTask[])[] {
  const groups = new Map<string, CloudAgentTask[]>();
  for (const task of tasks) {
    const id = spawnId(task);
    if (task.kind !== 'subagent' || id === null) continue;
    const key = isCodexSpawn(task)
      ? `codex\u0000${task.parentTaskId ?? ''}\u0000${task.spawnTurnId ?? ''}\u0000${id}`
      : `task\u0000${task.taskId}`;
    const group = groups.get(key);
    if (group) group.push(task);
    else groups.set(key, [task]);
  }
  return [...groups.values()];
}

function spawnPart(
  group: readonly CloudAgentTask[],
  toolUseId: string,
): RemoteControlChatPart | undefined {
  const [task] = group;
  if (task === undefined) return undefined;
  const input = isCodexSpawn(task)
    ? JSON.stringify({
        receiverThreadIds: group.flatMap((member) =>
          member.native.threadId === undefined ? [] : [member.native.threadId],
        ),
      })
    : JSON.stringify({
        ...(task.description === null ? {} : { description: task.description }),
        ...(task.prompt === null ? {} : { prompt: task.prompt }),
        ...(task.subagentType === null
          ? {}
          : { subagent_type: task.subagentType }),
        ...(task.background ? { run_in_background: true } : {}),
      });
  return {
    kind: 'tool_use',
    data: {
      toolUseId,
      toolName: isCodexSpawn(task) ? 'spawnAgent' : 'Agent',
      input,
    },
  };
}

function rerooted(task: CloudAgentTask): CloudAgentTask {
  return task.parentTaskId === null ? task : { ...task, parentTaskId: null };
}

function withTasks(
  fold: AgentTaskFoldState,
  tasks: readonly CloudAgentTask[],
): AgentTaskFoldState {
  let next = fold;
  for (const task of tasks) next = applyAgentTaskUpsert(next, task) ?? next;
  return next;
}

function projectGroup(
  fold: AgentTaskFoldState,
  group: readonly CloudAgentTask[],
  byId: ReadonlyMap<string, CloudAgentTask>,
): AgentTaskRowPart | undefined {
  const [first] = group;
  const toolUseId = first === undefined ? null : spawnId(first);
  const spawn = toolUseId === null ? undefined : spawnPart(group, toolUseId);
  if (first === undefined || spawn === undefined) return undefined;
  const [part] = projectAgentParts(
    [spawn],
    fold,
    first.spawnTurnId ?? undefined,
  );
  if (part === undefined || part.kind !== 'agent') return undefined;
  const parent =
    first.parentTaskId === null ? undefined : byId.get(first.parentTaskId);
  const data =
    part.data !== null && typeof part.data === 'object' ? part.data : {};
  const senderThreadId = parent?.native.threadId;
  return {
    taskIds: group.map((task) => task.taskId),
    parentToolUseId:
      parent === undefined || isCodexSpawn(first) ? null : spawnId(parent),
    part:
      isCodexSpawn(first) && senderThreadId !== undefined
        ? { ...part, data: { ...data, senderThreadId } }
        : part,
  };
}

export function agentTaskRowParts(
  tasks: readonly CloudAgentTask[],
): readonly AgentTaskRowPart[] {
  const byId = new Map(tasks.map((task) => [task.taskId, task]));
  const parts: AgentTaskRowPart[] = [];
  for (const group of spawnGroups(tasks)) {
    const fold = withTasks(EMPTY_AGENT_TASK_FOLD, group.map(rerooted));
    const projected = projectGroup(fold, group, byId);
    if (projected) parts.push(projected);
  }
  return parts;
}

export function agentTaskTranscriptPart(input: {
  readonly taskId: string;
  readonly tasks: readonly CloudAgentTask[];
  readonly messages: readonly CloudCoreMessage[];
  readonly toolActivity: readonly CloudCoreToolActivity[];
  readonly taskErrors?: readonly CloudAgentTaskError[];
}): RemoteControlChatPart | undefined {
  const target = input.tasks.find((task) => task.taskId === input.taskId);
  const toolUseId = target === undefined ? null : spawnId(target);
  if (target === undefined || toolUseId === null || target.kind !== 'subagent')
    return undefined;
  const byId = new Map(input.tasks.map((task) => [task.taskId, task]));
  const nested = descendantTasks(
    input.tasks,
    target.taskId,
    AGENT_TASK_FOLD_MAX_TASKS - 1,
  );
  let base: AgentTaskFoldState = {
    ...EMPTY_AGENT_TASK_FOLD,
    entryLimit: Number.POSITIVE_INFINITY,
  };
  for (const [turnId, turnSourceKey] of transcriptTurnKeys(nested, input))
    base = applyAgentTaskTurnIdentity(base, turnId, turnSourceKey);
  base = withTasks(base, [rerooted(target), ...nested]);
  const fold = agentTaskFoldFromHistory({
    base,
    toolActivity: input.toolActivity,
    messages: input.messages,
    ...(input.taskErrors === undefined ? {} : { taskErrors: input.taskErrors }),
  });
  return projectGroup(fold, [target], byId)?.part;
}

function withoutTaskSuffix(
  sourceKey: string,
  taskId: string | undefined,
): string | undefined {
  if (taskId === undefined) return sourceKey;
  const suffix = `:task:${taskId}`;
  return sourceKey.endsWith(suffix)
    ? sourceKey.slice(0, -suffix.length)
    : undefined;
}

function namesTask(call: CloudCoreToolCall, task: CloudAgentTask): boolean {
  const thread = task.native.threadId;
  return (
    call.agentTask?.taskId === task.taskId ||
    call.agentTasks?.some((named) => named.taskId === task.taskId) === true ||
    call.codexCollab?.receiverTaskIds.includes(task.taskId) === true ||
    (thread !== undefined &&
      call.codexCollab?.receiverThreadIds.includes(thread) === true)
  );
}

function spawnCallOf(
  task: CloudAgentTask,
  nested: readonly CloudAgentTask[],
  activity: readonly CloudCoreToolActivity[],
): CloudCoreToolCall | undefined {
  const callId = task.spawnToolCallId;
  if (callId === null) return undefined;
  const calls = activity.flatMap((entry) =>
    entry.kind === 'call' &&
    entry.call.toolCallId === callId &&
    entry.call.taskId === task.parentTaskId
      ? [entry.call]
      : [],
  );
  if (calls.length <= 1) return calls[0];
  const named = calls.find((call) => namesTask(call, task));
  if (named !== undefined) return named;
  const unnamed = calls.filter(
    (call) => !nested.some((other) => namesTask(call, other)),
  );
  const siblings = nested
    .filter(
      (other) =>
        other.parentTaskId === task.parentTaskId &&
        other.spawnToolCallId === callId &&
        !calls.some((call) => namesTask(call, other)),
    )
    .sort(
      (left, right) =>
        (left.createdAtMs ?? 0) - (right.createdAtMs ?? 0) ||
        left.taskId.localeCompare(right.taskId),
    );
  return unnamed[siblings.indexOf(task)];
}

function transcriptTurnKeys(
  nested: readonly CloudAgentTask[],
  rows: {
    readonly messages: readonly CloudCoreMessage[];
    readonly toolActivity: readonly CloudCoreToolActivity[];
  },
): ReadonlyMap<string, string> {
  const keys = new Map<string, string>();
  for (const message of rows.messages) {
    if (message.turnId === undefined || message.sourceKey === undefined)
      continue;
    const key = withoutTaskSuffix(message.sourceKey, message.taskId);
    if (key !== undefined && !keys.has(message.turnId))
      keys.set(message.turnId, key);
  }
  for (const task of nested) {
    if (
      task.spawnTurnId === null ||
      task.parentTaskId === null ||
      keys.has(task.spawnTurnId)
    )
      continue;
    const call = spawnCallOf(task, nested, rows.toolActivity);
    const key =
      call?.sourceKey === undefined
        ? undefined
        : withoutTaskSuffix(call.sourceKey, task.parentTaskId);
    if (key !== undefined) keys.set(task.spawnTurnId, key);
  }
  return keys;
}

function descendantTasks(
  tasks: readonly CloudAgentTask[],
  taskId: string,
  limit: number,
): readonly CloudAgentTask[] {
  const found: CloudAgentTask[] = [];
  const seen = new Set([taskId]);
  const queue = [taskId];
  for (let index = 0; index < queue.length && found.length < limit; index += 1)
    for (const task of tasks) {
      if (task.parentTaskId !== queue[index] || seen.has(task.taskId)) continue;
      seen.add(task.taskId);
      queue.push(task.taskId);
      found.push(task);
      if (found.length >= limit) break;
    }
  return found;
}

export const AGENT_TASK_TRANSCRIPT_DESCENDANTS_MAX = 16;

export function agentTaskTranscriptTaskIds(
  tasks: readonly CloudAgentTask[],
  taskId: string,
): readonly string[] {
  const ids = [taskId];
  const seen = new Set(ids);
  for (
    let index = 0;
    index < ids.length && ids.length <= AGENT_TASK_TRANSCRIPT_DESCENDANTS_MAX;
    index += 1
  ) {
    for (const task of tasks) {
      if (
        task.parentTaskId !== ids[index] ||
        task.kind !== 'subagent' ||
        seen.has(task.taskId)
      )
        continue;
      seen.add(task.taskId);
      ids.push(task.taskId);
    }
  }
  return ids.slice(0, AGENT_TASK_TRANSCRIPT_DESCENDANTS_MAX + 1);
}

export function agentTaskForSubagentNode(
  tasks: readonly CloudAgentTask[],
  node: { readonly id: string; readonly kind: string },
): CloudAgentTask | undefined {
  if (node.kind === 'codex-native')
    return tasks.find((task) => task.native.threadId === node.id);
  if (node.kind !== 'claude-native') return undefined;
  return tasks.find(
    (task) =>
      !isCodexSpawn(task) &&
      (task.spawnToolCallId === node.id || task.native.toolUseId === node.id),
  );
}

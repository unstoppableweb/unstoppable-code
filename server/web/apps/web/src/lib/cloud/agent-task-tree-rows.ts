/**
 * Agent cards from Core task rows (CAN-5206). A task whose spawn call is not
 * in the loaded transcript (an older turn, or a closed tab's chat) gets the
 * card the fold would build for it, by projecting a stand-in spawn call
 * through the same fold. A card built here and one built from the transcript
 * are therefore the same part, and the shared tree reads both alike.
 */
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

/** One card built from task rows. */
export interface AgentTaskRowPart {
  /** Tasks the card stands for (several for a multi-receiver Codex spawn). */
  readonly taskIds: readonly string[];
  /**
   * The Claude tree node the card hangs from: its parent task's spawn call.
   * Codex cards name their parent through `senderThreadId` instead.
   */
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

/**
 * Subagent tasks grouped by the spawn call that created them: one task for
 * Claude, every receiver of one Codex spawn together.
 */
function spawnGroups(
  tasks: readonly CloudAgentTask[],
): readonly (readonly CloudAgentTask[])[] {
  const groups = new Map<string, CloudAgentTask[]>();
  for (const task of tasks) {
    const id = spawnId(task);
    if (task.kind !== 'subagent' || id === null) continue;
    // Codex call ids repeat across turns, so the turn is part of the spawn.
    const key = isCodexSpawn(task)
      ? `codex\u0000${task.parentTaskId ?? ''}\u0000${task.spawnTurnId ?? ''}\u0000${id}`
      : `task\u0000${task.taskId}`;
    const group = groups.get(key);
    if (group) group.push(task);
    else groups.set(key, [task]);
  }
  return [...groups.values()];
}

/**
 * The spawn call a group's card is projected from. A Codex spawn names its
 * receivers, as the call's own collaboration evidence would.
 */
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

/** The task as a root spawn, so the fold indexes it at the root scope. */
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

/**
 * Project a group's stand-in spawn call. A nested group is lifted to the
 * root scope first; a Codex card then takes its parent's thread as sender.
 */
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

/**
 * A card for every subagent spawn in the task rows, parents before
 * children. Cards carry no child rows: the rows hold only task state.
 */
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

/**
 * One task's card with every child row the paged transcript reads fetched;
 * unlike the live card (200 rows), it evicts nothing, so paging back to the
 * task's start reaches its first row. Nested agents inside it are
 * folded from its nested task rows, as on the live card. Undefined when the
 * task is not a subagent.
 */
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
  // Only the target and its nested tasks are folded: the card shows nothing
  // else, and unrelated finished tasks would otherwise count toward the
  // fold's task retention and could evict the target. The target stands
  // alone, so a multi-receiver Codex spawn's receiver gets its own card.
  const nested = descendantTasks(
    input.tasks,
    target.taskId,
    AGENT_TASK_FOLD_MAX_TASKS - 1,
  );
  // Rows carry the task stream key `<turnSourceKey>:task:<taskId>`, and a
  // nested spawn is matched through its turn's source key. A closed tab's
  // transcript has no root messages to register them, so every turn its
  // rows show is registered first, as the live stream's root turns are.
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

/** Whether a spawn call names the task as its own receiver. */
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

/**
 * The parent's spawn call that started a nested task. Call ids repeat when
 * a resumed subagent reuses one in a later turn, so the call that names the
 * task as a receiver wins; failing that, the tasks sharing a call id take
 * the calls in order, earliest task first.
 */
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

/**
 * Each turn's source key, as a transcript's rows show it: a message names
 * its turn and its (task) stream key, and a nested task's spawn call carries
 * the key of the turn the nested task names as its spawn turn.
 */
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

/** A task's nested tasks, nearest first, at most `limit`. */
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

/** Most nested tasks one subagent chat reads transcripts of. */
export const AGENT_TASK_TRANSCRIPT_DESCENDANTS_MAX = 16;

/**
 * A task and its nested subagent tasks, nearest first. A chat shows nested
 * agents as cards with their own rows, so it reads their transcripts too.
 */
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

/** The task a Subagents tree node stands for: a Claude spawn or a Codex thread. */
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

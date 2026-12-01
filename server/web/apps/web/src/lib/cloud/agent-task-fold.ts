import { codexAgentState } from '@canopy/agent-transcript/lib/agent-block-state';
import {
  agentTaskCardFields,
  agentTaskCardState,
  agentTaskCardUsage,
  isAgentTaskCardTerminal,
} from '@canopy/agent-transcript/agent-tasks';
import { mergeToolResults } from '@canopy/agent-transcript/lib/message-transforms';
import type { DisplayBlock } from '@canopy/agent-transcript/message-display';
import type {
  CodexAgentCallBlock,
  CodexAgentReceiver,
  CodexAgentState,
  PersistedChatBlock,
  PersistedChatMessage,
} from '@canopy/agent-transcript/types';
import {
  AGENT_TASK_MAX_DEPTH,
  isAgentTaskTerminalStatus,
} from '@canopy/protocol/cloud-session';
import type {
  RemoteControlChatAgentBlockData,
  RemoteControlChatPart,
} from '@canopy/protocol/remote-control/shell';
import { codexToolCall } from '@canopy/ui-shared/components';
import {
  coreToolCallToPart,
  reasoningPart,
} from '@/lib/cloud/cloud-tool-parts';
import {
  agentTaskSpawnKey,
  agentTaskTurnIdentity,
  agentTaskTurnSpawnKeys,
  isAgentSpawnToolName,
  readCodexCollabEvidence,
  type CloudAgentTask,
  type CloudAgentTaskError,
  type CloudCodexCollab,
  type CloudCoreMessage,
  type CloudCoreToolActivity,
  type CloudCoreToolCall,
  type CloudCoreAssistantContentBlock,
  type CloudCoreToolResult,
  type CloudWireFrame,
} from '@/lib/cloud/core-wire';

// Cloud parts never cross the desktop's byte-limited delegation wire. Bound
// browser memory by entries, characters and depth, using Portal truncation markers.
const AGENT_TASK_ENTRY_LIMIT = 200;
const AGENT_TASK_TEXT_MAX_CHARS = 16_000;
export const AGENT_TASK_FOLD_MAX_TASKS = 256;
const AGENT_TASK_FOLD_MAX_SETTLED = 2048;
const AGENT_TASK_EVENT_ID_MEMORY = 256;
/**
 * Identity keys of entries a task card dropped past its entry limit. A tool
 * call stores two keys, so this remembers about ten times
 * `AGENT_TASK_ENTRY_LIMIT` evicted entries. Past that, the oldest keys are
 * forgotten, and a full replay of history re-adds those oldest entries (and
 * counts them again) once.
 */
const AGENT_TASK_EVICTED_KEY_MEMORY = 4096;

interface AgentTaskEntryIdentity {
  readonly messageId?: string;
  readonly sourceKey?: string;
  readonly turnId?: string;
}
type AgentTaskTextEntry = AgentTaskEntryIdentity & {
  readonly kind: 'text' | 'reasoning';
  readonly text: string;
  readonly truncated?: true;
  /**
   * Live text a `message.finish` frame set to its authoritative final text.
   * A durable row from the same source replaces it outright, since its
   * segmentation may differ from the live one.
   */
  readonly reconciled?: true;
  /** A durable entry's position within its message row. */
  readonly blockKey?: string;
};
type AgentTaskToolEntry = AgentTaskEntryIdentity & {
  readonly kind: 'tool';
  readonly toolCallId?: string;
  readonly call?: CloudCoreToolCall;
  readonly result?: CloudCoreToolResult;
};
/** A failure inside the task, as Core's `task_error` event reported it. */
type AgentTaskErrorEntry = AgentTaskEntryIdentity & {
  readonly kind: 'error';
  readonly text: string;
  readonly errorCode?: string;
  /** Core's time for a durable error; a live one keeps its stream position. */
  readonly occurredAtMs?: number;
};
type AgentTaskEntry =
  | AgentTaskTextEntry
  | AgentTaskToolEntry
  | AgentTaskErrorEntry;
interface AgentTaskActivity {
  readonly entries: readonly AgentTaskEntry[];
  /** Distinct entries dropped past the entry limit. */
  readonly omitted: number;
  /** Identity keys of the dropped entries, so a replay never re-adds them. */
  readonly evictedKeys: ReadonlySet<string>;
  readonly appliedEventIds: ReadonlySet<string>;
  readonly appliedMessageIds: ReadonlySet<string>;
}
type AgentTaskCardRef = Pick<
  CloudAgentTask,
  | 'taskId'
  | 'parentTaskId'
  | 'spawnTurnId'
  | 'spawnToolCallId'
  | 'kind'
  | 'harness'
  | 'native'
  | 'title'
  | 'prompt'
  | 'subagentType'
  | 'model'
  | 'thinkingEffort'
  | 'status'
  | 'approvalPending'
  | 'stopReason'
  | 'background'
  | 'usage'
  | 'costUsd'
  | 'summary'
  | 'error'
  | 'createdAtMs'
  | 'startedAtMs'
  | 'completedAtMs'
  | 'stateVersion'
  | 'stoppable'
>;
interface SettledAgentTask {
  readonly task: AgentTaskCardRef;
  readonly sourceKey?: string;
  readonly spawnKeys: readonly string[];
}
/** One Codex collaboration call, its call and result evidence merged. */
interface CodexCollabRecord {
  /** Evidence order: bumped whenever the call's evidence changes. */
  readonly seq: number;
  readonly scopeTaskId: string | null;
  readonly turnKey?: string;
  readonly callId: string;
  readonly collab: CloudCodexCollab;
}
/** The latest live/settled transition of a Codex task, in evidence order. */
interface CodexLifecycle {
  readonly seq: number;
  readonly status: 'inProgress' | 'completed' | 'failed';
}
interface CodexCollabState {
  readonly seq: number;
  readonly records: ReadonlyMap<string, CodexCollabRecord>;
  /** Record keys by issuing scope (`''` is the root), oldest first. */
  readonly scopes: ReadonlyMap<string, readonly string[]>;
  /** Record keys that mention each receiver thread, oldest first. */
  readonly byReceiver: ReadonlyMap<string, readonly string[]>;
  readonly lifecycle: ReadonlyMap<string, CodexLifecycle>;
  /** Codex subagent task of each native thread. */
  readonly threadTasks: ReadonlyMap<string, string>;
  /** The evidence order of each task's latest card-affecting change. */
  readonly stamps: ReadonlyMap<string, number>;
}
export interface AgentTaskFoldState {
  readonly tasks: ReadonlyMap<string, CloudAgentTask>;
  readonly activity: ReadonlyMap<string, AgentTaskActivity>;
  readonly spawnIndex: ReadonlyMap<string, string>;
  readonly taskSourceKeys: ReadonlyMap<string, string>;
  readonly order: readonly string[];
  readonly sourceKeysByTurnId: ReadonlyMap<string, string>;
  readonly settled: ReadonlyMap<string, SettledAgentTask>;
  readonly settledSpawnIndex: ReadonlyMap<string, string>;
  readonly codex: CodexCollabState;
  /**
   * Entries a task card keeps; absent keeps `AGENT_TASK_ENTRY_LIMIT`. Only
   * a fold over paged task transcripts lifts it, to keep every fetched row
   * (CAN-5206).
   */
  readonly entryLimit?: number;
}
const EMPTY_CODEX_COLLAB: CodexCollabState = {
  seq: 0,
  records: new Map(),
  scopes: new Map(),
  byReceiver: new Map(),
  lifecycle: new Map(),
  threadTasks: new Map(),
  stamps: new Map(),
};
export const EMPTY_AGENT_TASK_FOLD: AgentTaskFoldState = {
  tasks: new Map(),
  activity: new Map(),
  spawnIndex: new Map(),
  taskSourceKeys: new Map(),
  order: [],
  sourceKeysByTurnId: new Map(),
  settled: new Map(),
  settledSpawnIndex: new Map(),
  codex: EMPTY_CODEX_COLLAB,
};
const EMPTY_ACTIVITY: AgentTaskActivity = {
  entries: [],
  omitted: 0,
  evictedKeys: new Set(),
  appliedEventIds: new Set(),
  appliedMessageIds: new Set(),
};

function registerTask(
  state: AgentTaskFoldState,
  taskId: string,
  reconcileRetention = false,
): AgentTaskFoldState {
  if (state.order.includes(taskId))
    return reconcileRetention ? retainTasks(state) : state;
  const order = [...state.order, taskId];
  return retainTasks({ ...state, order });
}

function retainTasks(state: AgentTaskFoldState): AgentTaskFoldState {
  if (state.order.length <= AGENT_TASK_FOLD_MAX_TASKS) return state;
  const protectedIds = new Set<string>();
  for (const id of state.order) {
    if (terminalTask(state.tasks.get(id))) continue;
    let ancestor: string | null = id;
    const visited = new Set<string>();
    while (ancestor !== null && !visited.has(ancestor)) {
      visited.add(ancestor);
      protectedIds.add(ancestor);
      ancestor = state.tasks.get(ancestor)?.parentTaskId ?? null;
    }
  }
  let excess = state.order.length - AGENT_TASK_FOLD_MAX_TASKS;
  const evicted = new Set<string>();
  const order = state.order.filter((id) => {
    if (excess === 0 || protectedIds.has(id)) return true;
    evicted.add(id);
    excess--;
    return false;
  });
  // Overflow is limited by the 16 live tasks per session and their ancestry.
  if (evicted.size === 0) return state;
  const tasks = new Map(state.tasks);
  const activity = new Map(state.activity);
  const spawnIndex = new Map(state.spawnIndex);
  const taskSourceKeys = new Map(state.taskSourceKeys);
  for (const id of evicted) {
    tasks.delete(id);
    activity.delete(id);
    taskSourceKeys.delete(id);
  }
  for (const [key, id] of spawnIndex)
    if (evicted.has(id)) spawnIndex.delete(key);
  return {
    ...state,
    tasks,
    activity,
    spawnIndex,
    taskSourceKeys,
    order,
    codex: evictCodexTasks(state.codex, evicted, state.settled),
  };
}

function taskSpawnKeys(
  task: AgentTaskCardRef,
  sourceKey: string | undefined,
  sourceKeysByTurnId: ReadonlyMap<string, string>,
): string[] {
  if (task.spawnToolCallId === null) return [];
  return [
    ...new Set([
      agentTaskSpawnKey(task.parentTaskId, task.spawnToolCallId),
      ...agentTaskTurnSpawnKeys(task, sourceKey, sourceKeysByTurnId),
    ]),
  ];
}

function rememberSettledTask(
  state: AgentTaskFoldState,
  task: CloudAgentTask,
  sourceKey: string | undefined,
): AgentTaskFoldState {
  if (!terminalTask(task) && !state.settled.has(task.taskId)) return state;
  const settled = new Map(state.settled);
  const settledSpawnIndex = new Map(state.settledSpawnIndex);
  const previous = settled.get(task.taskId);
  for (const key of previous?.spawnKeys ?? [])
    if (settledSpawnIndex.get(key) === task.taskId)
      settledSpawnIndex.delete(key);
  if (!terminalTask(task)) settled.delete(task.taskId);
  else {
    const ref: AgentTaskCardRef = {
      taskId: task.taskId,
      parentTaskId: task.parentTaskId,
      spawnTurnId: task.spawnTurnId,
      spawnToolCallId: task.spawnToolCallId,
      kind: task.kind,
      harness: task.harness,
      native: task.native,
      title: task.title,
      prompt: task.prompt,
      subagentType: task.subagentType,
      model: task.model,
      thinkingEffort: task.thinkingEffort,
      status: task.status,
      approvalPending: task.approvalPending,
      stopReason: task.stopReason,
      background: task.background,
      usage: task.usage,
      costUsd: task.costUsd,
      summary: task.summary,
      error: task.error,
      createdAtMs: task.createdAtMs,
      startedAtMs: task.startedAtMs,
      completedAtMs: task.completedAtMs,
      stateVersion: task.stateVersion,
    };
    const spawnKeys = taskSpawnKeys(ref, sourceKey, state.sourceKeysByTurnId);
    settled.set(task.taskId, { task: ref, sourceKey, spawnKeys });
    for (const key of spawnKeys) settledSpawnIndex.set(key, task.taskId);
  }
  let codex = state.codex;
  if (settled.size > AGENT_TASK_FOLD_MAX_SETTLED) {
    const oldestId = settled.keys().next().value;
    if (oldestId !== undefined) {
      const oldest = settled.get(oldestId);
      settled.delete(oldestId);
      for (const key of oldest?.spawnKeys ?? [])
        if (settledSpawnIndex.get(key) === oldestId)
          settledSpawnIndex.delete(key);
      if (!state.tasks.has(oldestId))
        codex = forgetCodexTasks(codex, new Set([oldestId]));
    }
  }
  return { ...state, settled, settledSpawnIndex, codex };
}

// Codex collaboration evidence (CAN-4049). Every collab call and result,
// root or task-scoped, is kept as one record per issuing scope, turn and
// call id, so a follow-up refreshes the card its receivers belong to and an
// exact replay changes nothing.
const CODEX_COLLAB_SCOPE_LIMIT = AGENT_TASK_FOLD_MAX_TASKS;
const CODEX_COLLAB_SCOPE_RECORDS = AGENT_TASK_ENTRY_LIMIT;
const CODEX_FOLLOW_UP_TOOLS: ReadonlySet<string> = new Set([
  'wait',
  'sendInput',
  'resumeAgent',
  'closeAgent',
]);

function codexScopeKey(scopeTaskId: string | null): string {
  return scopeTaskId ?? '';
}

function codexTurn(
  fold: AgentTaskFoldState,
  turnKey: string | undefined,
): string | undefined {
  return turnKey === undefined
    ? undefined
    : (fold.sourceKeysByTurnId.get(turnKey) ?? turnKey);
}

/**
 * The record of a call in a scope. A record or a lookup without a turn
 * matches any turn, preferring the latest such record.
 */
function findCodexRecordKey(
  fold: AgentTaskFoldState,
  scopeTaskId: string | null,
  callId: string,
  turnKey: string | undefined,
): string | undefined {
  const turn = codexTurn(fold, turnKey);
  let loose: string | undefined;
  for (const key of fold.codex.scopes.get(codexScopeKey(scopeTaskId)) ?? []) {
    const record = fold.codex.records.get(key);
    if (record?.callId !== callId) continue;
    const recordTurn = codexTurn(fold, record.turnKey);
    if (turn !== undefined && recordTurn === turn) return key;
    if (turn === undefined || recordTurn === undefined) loose = key;
  }
  return loose;
}

function mergeCodexReceivers(
  base: Readonly<Record<string, CodexAgentReceiver>> | undefined,
  next: Readonly<Record<string, CodexAgentReceiver>> | undefined,
): Readonly<Record<string, CodexAgentReceiver>> | undefined {
  if (next === undefined) return base;
  if (base === undefined) return next;
  const merged: Record<string, CodexAgentReceiver> = { ...base };
  for (const [id, receiver] of Object.entries(next))
    merged[id] = { ...merged[id], ...receiver };
  return merged;
}

/** One call's evidence with its other half (call or result) folded in. */
function mergeCodexCollab(
  base: CloudCodexCollab | undefined,
  next: CloudCodexCollab,
): CloudCodexCollab {
  if (base === undefined) return next;
  const tool = base.tool ?? next.tool;
  const senderThreadId = next.senderThreadId ?? base.senderThreadId;
  const prompt = base.prompt ?? next.prompt;
  const model = base.model ?? next.model;
  const reasoningEffort = base.reasoningEffort ?? next.reasoningEffort;
  const status = next.status ?? base.status;
  const receiverAgents = mergeCodexReceivers(
    base.receiverAgents,
    next.receiverAgents,
  );
  return {
    ...(tool === undefined ? {} : { tool }),
    ...(senderThreadId === undefined ? {} : { senderThreadId }),
    receiverThreadIds:
      next.receiverThreadIds.length > 0
        ? next.receiverThreadIds
        : base.receiverThreadIds,
    receiverTaskIds:
      next.receiverTaskIds.length > 0
        ? next.receiverTaskIds
        : base.receiverTaskIds,
    ...(prompt === undefined ? {} : { prompt }),
    ...(model === undefined ? {} : { model }),
    ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    ...(status === undefined ? {} : { status }),
    agentsStates: { ...base.agentsStates, ...next.agentsStates },
    ...(receiverAgents === undefined ? {} : { receiverAgents }),
  };
}

function sameCodexCollab(
  left: CloudCodexCollab,
  right: CloudCodexCollab,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function withoutCodexRecords(
  codex: CodexCollabState,
  dropped: ReadonlySet<string>,
): CodexCollabState {
  if (dropped.size === 0) return codex;
  const records = new Map(codex.records);
  for (const key of dropped) records.delete(key);
  const keep = (keys: readonly string[]): readonly string[] =>
    keys.filter((key) => !dropped.has(key));
  const scopes = new Map<string, readonly string[]>();
  for (const [scope, keys] of codex.scopes) {
    const kept = keep(keys);
    if (kept.length > 0) scopes.set(scope, kept);
  }
  const byReceiver = new Map<string, readonly string[]>();
  for (const [thread, keys] of codex.byReceiver) {
    const kept = keep(keys);
    if (kept.length > 0) byReceiver.set(thread, kept);
  }
  return { ...codex, records, scopes, byReceiver };
}

/** Keep each scope's newest records and the newest task scopes. */
function boundCodexRecords(codex: CodexCollabState): CodexCollabState {
  const dropped = new Set<string>();
  for (const keys of codex.scopes.values())
    for (const key of keys.slice(
      0,
      Math.max(0, keys.length - CODEX_COLLAB_SCOPE_RECORDS),
    ))
      dropped.add(key);
  let excess = codex.scopes.size - CODEX_COLLAB_SCOPE_LIMIT;
  for (const [scope, keys] of codex.scopes) {
    if (excess <= 0) break;
    if (scope === '') continue;
    for (const key of keys) dropped.add(key);
    excess--;
  }
  return withoutCodexRecords(codex, dropped);
}

/**
 * Drop an evicted task's collaboration records. Its thread mapping and
 * lifecycle stay while the settled store keeps the task, so its receiver
 * keeps resolving to the settled task and stale spawn or follow-up evidence
 * cannot outrank its terminal state; they go with the settled entry.
 */
function evictCodexTasks(
  codex: CodexCollabState,
  evicted: ReadonlySet<string>,
  settled: ReadonlyMap<string, SettledAgentTask>,
): CodexCollabState {
  const dropped = new Set<string>();
  for (const id of evicted)
    for (const key of codex.scopes.get(id) ?? []) dropped.add(key);
  return forgetCodexTasks(
    withoutCodexRecords(codex, dropped),
    new Set([...evicted].filter((id) => !settled.has(id))),
  );
}

/** Forget the thread, lifecycle and stamp of tasks the fold no longer has. */
function forgetCodexTasks(
  codex: CodexCollabState,
  forgotten: ReadonlySet<string>,
): CodexCollabState {
  if (forgotten.size === 0) return codex;
  const lifecycle = new Map(codex.lifecycle);
  const stamps = new Map(codex.stamps);
  const threadTasks = new Map(codex.threadTasks);
  for (const id of forgotten) {
    lifecycle.delete(id);
    stamps.delete(id);
  }
  for (const [thread, id] of threadTasks)
    if (forgotten.has(id)) threadTasks.delete(thread);
  return { ...codex, lifecycle, stamps, threadTasks };
}

function recordCodexCollab(
  fold: AgentTaskFoldState,
  scopeTaskId: string | null,
  turnKey: string | undefined,
  callId: string,
  collab: CloudCodexCollab,
): AgentTaskFoldState {
  const codex = fold.codex;
  const existingKey = findCodexRecordKey(fold, scopeTaskId, callId, turnKey);
  const existing =
    existingKey === undefined ? undefined : codex.records.get(existingKey);
  const merged = mergeCodexCollab(existing?.collab, collab);
  const resolvedTurn = existing?.turnKey ?? turnKey;
  const changed =
    existing === undefined || !sameCodexCollab(existing.collab, merged);
  if (!changed && existing.turnKey === resolvedTurn) return fold;
  const seq = changed ? codex.seq + 1 : codex.seq;
  const scope = codexScopeKey(scopeTaskId);
  const key = existingKey ?? `${scope}\u0000${seq}`;
  const records = new Map(codex.records);
  records.set(key, {
    seq: changed ? seq : existing.seq,
    scopeTaskId,
    ...(resolvedTurn === undefined ? {} : { turnKey: resolvedTurn }),
    callId,
    collab: merged,
  });
  const scopes = new Map(codex.scopes);
  if (existingKey === undefined)
    scopes.set(scope, [...(scopes.get(scope) ?? []), key]);
  const byReceiver = new Map(codex.byReceiver);
  const stamps = new Map(codex.stamps);
  for (const thread of merged.receiverThreadIds) {
    const keys = byReceiver.get(thread) ?? [];
    if (!keys.includes(key)) byReceiver.set(thread, [...keys, key]);
    const taskId = codex.threadTasks.get(thread);
    if (changed && taskId !== undefined) stamps.set(taskId, seq);
  }
  return {
    ...fold,
    codex: boundCodexRecords({
      ...codex,
      seq,
      records,
      scopes,
      byReceiver,
      stamps,
    }),
  };
}

type CodexLiveClass = 'live' | 'terminal';

function codexLiveClass(
  status: CloudAgentTask['status'],
): CodexLiveClass | undefined {
  if (status === 'unknown') return undefined;
  return isAgentTaskTerminalStatus(status) ? 'terminal' : 'live';
}

function isCodexSubagent(
  task: Pick<CloudAgentTask, 'harness' | 'kind'>,
): boolean {
  return task.harness === 'CODEX' && task.kind === 'subagent';
}

/**
 * Index a Codex task's thread and record an accepted live/settled transition
 * as the equivalent of desktop's child-turn observation. Metadata-only
 * upserts record nothing.
 */
function withCodexTask(
  codex: CodexCollabState,
  previous: Pick<CloudAgentTask, 'status'> | undefined,
  task: CloudAgentTask,
): CodexCollabState {
  if (!isCodexSubagent(task)) return codex;
  let next = codex;
  const thread = task.native.threadId;
  if (thread !== undefined && next.threadTasks.get(thread) !== task.taskId) {
    const threadTasks = new Map(next.threadTasks);
    threadTasks.set(thread, task.taskId);
    next = { ...next, threadTasks };
  }
  const before =
    previous === undefined ? undefined : codexLiveClass(previous.status);
  const after = codexLiveClass(task.status);
  if (after === undefined || after === before) return next;
  const seq = next.seq + 1;
  const lifecycle = new Map(next.lifecycle);
  lifecycle.set(task.taskId, {
    seq,
    status:
      after === 'live'
        ? 'inProgress'
        : task.status === 'failed' || task.status === 'lost'
          ? 'failed'
          : 'completed',
  });
  const stamps = new Map(next.stamps);
  stamps.set(task.taskId, seq);
  return { ...next, seq, lifecycle, stamps };
}

/**
 * A durable read sees each task once, at its latest version, where its spawn
 * was recorded. A task still live there was (re)started after every earlier
 * observation, so its live transition becomes the newest evidence.
 */
function restampLiveCodexTasks(fold: AgentTaskFoldState): AgentTaskFoldState {
  const codex = fold.codex;
  const seq = codex.seq + 1;
  let lifecycle: Map<string, CodexLifecycle> | undefined;
  let stamps: Map<string, number> | undefined;
  for (const [taskId, entry] of codex.lifecycle) {
    if (entry.status !== 'inProgress' || entry.seq >= codex.seq) continue;
    lifecycle ??= new Map(codex.lifecycle);
    stamps ??= new Map(codex.stamps);
    lifecycle.set(taskId, { ...entry, seq });
    stamps.set(taskId, seq);
  }
  return lifecycle === undefined || stamps === undefined
    ? fold
    : { ...fold, codex: { ...codex, seq, lifecycle, stamps } };
}

function frameCodexCollab(frame: CloudWireFrame):
  | {
      readonly callId: string;
      readonly sourceKey?: string;
      readonly collab: CloudCodexCollab;
    }
  | undefined {
  const tool =
    frame.type === 'tool.call'
      ? frame.call
      : frame.type === 'tool.result'
        ? frame.result
        : undefined;
  return tool?.codexCollab === undefined || tool.toolCallId === undefined
    ? undefined
    : {
        callId: tool.toolCallId,
        ...(tool.sourceKey === undefined ? {} : { sourceKey: tool.sourceKey }),
        collab: tool.codexCollab,
      };
}

function codexReceiverTaskIds(
  fold: AgentTaskFoldState,
  receivers: readonly string[],
): string[] {
  const ids = new Set<string>();
  for (const thread of receivers) {
    const taskId = fold.codex.threadTasks.get(thread);
    if (taskId !== undefined && refOf(fold, taskId) !== undefined)
      ids.add(taskId);
  }
  return [...ids];
}

/**
 * The known Codex tasks a collaboration frame's receivers belong to: the
 * cards a follow-up refreshes. Empty for anything else.
 */
export function codexCollabReceiverTaskIds(
  state: AgentTaskFoldState,
  frame: CloudWireFrame,
  turnKey?: string,
  scopeTaskId: string | null = null,
): readonly string[] {
  const observed = frameCodexCollab(frame);
  if (observed === undefined) return [];
  const key = findCodexRecordKey(
    state,
    scopeTaskId,
    observed.callId,
    observed.sourceKey ?? turnKey,
  );
  const record = key === undefined ? undefined : state.codex.records.get(key);
  return codexReceiverTaskIds(
    state,
    record?.collab.receiverThreadIds ?? observed.collab.receiverThreadIds,
  );
}

/**
 * The known Codex tasks whose cards absorb this follow-up call. A follow-up
 * folds away only when it reaches a known card; until then, and whenever
 * agent tasks are off, it stays an ordinary tool call.
 */
function codexFollowUpTaskIds(
  fold: AgentTaskFoldState,
  scopeTaskId: string | null,
  callId: string,
  turnKey: string | undefined,
): readonly string[] {
  const key = findCodexRecordKey(fold, scopeTaskId, callId, turnKey);
  const record = key === undefined ? undefined : fold.codex.records.get(key);
  if (record === undefined || record.collab.tool === 'spawnAgent') return [];
  if (
    record.collab.tool !== undefined &&
    !CODEX_FOLLOW_UP_TOOLS.has(record.collab.tool)
  )
    return [];
  return codexReceiverTaskIds(fold, record.collab.receiverThreadIds);
}

/** Whether a collaboration frame is a follow-up that folds into a card. */
export function isFoldedCodexFollowUp(
  state: AgentTaskFoldState,
  frame: CloudWireFrame,
  turnKey?: string,
  scopeTaskId: string | null = null,
): boolean {
  const observed = frameCodexCollab(frame);
  return (
    observed !== undefined &&
    codexFollowUpTaskIds(
      state,
      scopeTaskId,
      observed.callId,
      observed.sourceKey ?? turnKey,
    ).length > 0
  );
}

/** The latest card-affecting evidence of each task, for change detection. */
export function codexTaskStamp(
  state: AgentTaskFoldState,
  taskId: string,
): number | undefined {
  return state.codex.stamps.get(taskId);
}

export function applyAgentTaskTurnIdentity(
  state: AgentTaskFoldState,
  turnId: string | undefined,
  sourceKey: string | undefined,
): AgentTaskFoldState {
  if (
    turnId === undefined ||
    sourceKey === undefined ||
    state.sourceKeysByTurnId.get(turnId) === sourceKey
  )
    return state;
  const sourceKeysByTurnId = new Map(state.sourceKeysByTurnId);
  sourceKeysByTurnId.set(turnId, sourceKey);
  const spawnIndex = new Map<string, string>();
  const settledSpawnIndex = new Map<string, string>();
  const settled = new Map(state.settled);
  for (const task of state.tasks.values())
    for (const key of taskSpawnKeys(
      task,
      state.taskSourceKeys.get(task.taskId),
      sourceKeysByTurnId,
    ))
      spawnIndex.set(key, task.taskId);
  for (const [id, entry] of settled) {
    const spawnKeys = taskSpawnKeys(
      entry.task,
      entry.sourceKey,
      sourceKeysByTurnId,
    );
    settled.set(id, { ...entry, spawnKeys });
    for (const key of spawnKeys) settledSpawnIndex.set(key, id);
  }
  return {
    ...state,
    sourceKeysByTurnId,
    spawnIndex,
    settledSpawnIndex,
    settled,
  };
}

function withMissingTaskSourceKey(
  state: AgentTaskFoldState,
  taskId: string,
  sourceKey: string | undefined,
): AgentTaskFoldState {
  if (sourceKey === undefined) return state;
  const live = state.tasks.get(taskId);
  const settledEntry = state.settled.get(taskId);
  let next = state;
  if (live && !state.taskSourceKeys.has(taskId)) {
    const taskSourceKeys = new Map(state.taskSourceKeys);
    taskSourceKeys.set(taskId, sourceKey);
    const spawnIndex = new Map(state.spawnIndex);
    for (const [key, id] of spawnIndex)
      if (id === taskId) spawnIndex.delete(key);
    for (const key of taskSpawnKeys(live, sourceKey, state.sourceKeysByTurnId))
      spawnIndex.set(key, taskId);
    next = { ...next, taskSourceKeys, spawnIndex };
  }
  if (settledEntry && settledEntry.sourceKey === undefined) {
    const spawnKeys = taskSpawnKeys(
      settledEntry.task,
      sourceKey,
      state.sourceKeysByTurnId,
    );
    const settled = new Map(state.settled);
    settled.set(taskId, { ...settledEntry, sourceKey, spawnKeys });
    const settledSpawnIndex = new Map(state.settledSpawnIndex);
    for (const key of settledEntry.spawnKeys)
      if (settledSpawnIndex.get(key) === taskId) settledSpawnIndex.delete(key);
    for (const key of spawnKeys) settledSpawnIndex.set(key, taskId);
    next = { ...next, settled, settledSpawnIndex };
  }
  return next;
}

export function applyAgentTaskUpsert(
  state: AgentTaskFoldState,
  task: CloudAgentTask,
  sourceKey?: string,
): AgentTaskFoldState | null {
  const input = state;
  if (task.parentTaskId === null)
    state = applyAgentTaskTurnIdentity(
      state,
      task.spawnTurnId ?? undefined,
      sourceKey,
    );
  const previous =
    state.tasks.get(task.taskId) ?? state.settled.get(task.taskId)?.task;
  if (previous && BigInt(previous.stateVersion) >= BigInt(task.stateVersion)) {
    const sourced = withMissingTaskSourceKey(state, task.taskId, sourceKey);
    return sourced === input ? null : sourced;
  }
  const tasks = new Map(state.tasks);
  tasks.set(task.taskId, task);
  const spawnIndex = new Map(state.spawnIndex);
  const taskSourceKeys = new Map(state.taskSourceKeys);
  if (sourceKey !== undefined) taskSourceKeys.set(task.taskId, sourceKey);
  for (const [key, id] of spawnIndex)
    if (id === task.taskId) spawnIndex.delete(key);
  const resolvedSourceKey =
    taskSourceKeys.get(task.taskId) ??
    state.settled.get(task.taskId)?.sourceKey;
  if (resolvedSourceKey !== undefined)
    taskSourceKeys.set(task.taskId, resolvedSourceKey);
  for (const key of taskSpawnKeys(
    task,
    resolvedSourceKey,
    state.sourceKeysByTurnId,
  ))
    spawnIndex.set(key, task.taskId);
  return registerTask(
    rememberSettledTask(
      {
        ...state,
        tasks,
        spawnIndex,
        taskSourceKeys,
        codex: withCodexTask(state.codex, previous, task),
      },
      task,
      resolvedSourceKey,
    ),
    task.taskId,
    true,
  );
}

function refOf(
  fold: AgentTaskFoldState,
  taskId: string,
): AgentTaskCardRef | undefined {
  return fold.tasks.get(taskId) ?? fold.settled.get(taskId)?.task;
}

function rememberEventId(
  ids: ReadonlySet<string>,
  id: string | undefined,
): ReadonlySet<string> {
  return id === undefined
    ? ids
    : rememberKeys(ids, [id], AGENT_TASK_EVENT_ID_MEMORY);
}

function rememberKeys(
  keys: ReadonlySet<string>,
  added: readonly string[],
  cap: number,
): ReadonlySet<string> {
  if (added.length === 0) return keys;
  const next = new Set(keys);
  for (const key of added) next.add(key);
  for (const oldest of next) {
    if (next.size <= cap) break;
    next.delete(oldest);
  }
  return next;
}

/** A tool call's key with its source, and its source-independent key. */
function toolEvictionKeys(
  sourceKey: string | undefined,
  toolCallId: string,
): [string, string] {
  return [
    `tool\u0000${sourceKey ?? ''}\u0000${toolCallId}`,
    `tool-id\u0000${toolCallId}`,
  ];
}

function durableTextKey(messageId: string, blockKey: string): string {
  return `text\u0000${messageId}\u0000${blockKey}`;
}

/** Keys that identify an entry across replays; live text has none. */
function evictionKeys(entry: AgentTaskEntry): readonly string[] {
  if (entry.kind === 'tool')
    return entry.toolCallId === undefined
      ? []
      : toolEvictionKeys(entry.sourceKey, entry.toolCallId);
  if (entry.kind === 'error') return [taskErrorKey(entry)];
  return entry.messageId !== undefined && entry.blockKey !== undefined
    ? [durableTextKey(entry.messageId, entry.blockKey)]
    : [];
}

/**
 * A task error's identity across the live stream and a durable replay, whose
 * event ids differ: one failure per stream key, code and message.
 */
function taskErrorKey(
  error: Pick<AgentTaskErrorEntry, 'sourceKey' | 'errorCode' | 'text'>,
): string {
  return `error\u0000${error.sourceKey ?? ''}\u0000${error.errorCode ?? ''}\u0000${error.text}`;
}

/**
 * Whether a tool call was dropped past the entry limit. A call without a
 * source matches a dropped call of that id from any source, the same way
 * `applyToolEntry` adopts a lone call.
 */
function isEvictedTool(
  evicted: ReadonlySet<string>,
  sourceKey: string | undefined,
  toolCallId: string,
): boolean {
  const [scoped, any] = toolEvictionKeys(sourceKey, toolCallId);
  return sourceKey === undefined
    ? evicted.has(any)
    : evicted.has(scoped) ||
        evicted.has(toolEvictionKeys(undefined, toolCallId)[0]);
}

function textEntry(
  kind: AgentTaskTextEntry['kind'],
  text: string,
  truncated?: true,
): AgentTaskTextEntry {
  return {
    kind,
    text: text.slice(0, AGENT_TASK_TEXT_MAX_CHARS),
    ...(truncated || text.length > AGENT_TASK_TEXT_MAX_CHARS
      ? { truncated: true }
      : {}),
  };
}

function setActivity(
  state: AgentTaskFoldState,
  taskId: string,
  previous: AgentTaskActivity,
  entries: readonly AgentTaskEntry[],
  eventId?: string,
): AgentTaskFoldState {
  const dropped = Math.max(
    0,
    entries.length - (state.entryLimit ?? AGENT_TASK_ENTRY_LIMIT),
  );
  const activity = new Map(state.activity);
  activity.set(taskId, {
    ...previous,
    entries: dropped > 0 ? entries.slice(dropped) : entries,
    omitted: previous.omitted + dropped,
    evictedKeys: rememberKeys(
      previous.evictedKeys,
      entries.slice(0, dropped).flatMap(evictionKeys),
      AGENT_TASK_EVICTED_KEY_MEMORY,
    ),
    appliedEventIds: rememberEventId(previous.appliedEventIds, eventId),
  });
  return registerTask({ ...state, activity }, taskId);
}

function applyToolEntry(
  state: AgentTaskFoldState,
  taskId: string,
  entry: CloudCoreToolActivity,
  eventId?: string,
): AgentTaskFoldState | null {
  if (!state.tasks.has(taskId) && state.settled.has(taskId)) return null;
  const previous = state.activity.get(taskId) ?? EMPTY_ACTIVITY;
  const id =
    entry.kind === 'call' ? entry.call.toolCallId : entry.result.toolCallId;
  const sourceKey =
    entry.kind === 'call' ? entry.call.sourceKey : entry.result.sourceKey;
  let index =
    id === undefined || sourceKey === undefined
      ? -1
      : previous.entries.findIndex(
          (item) =>
            item.kind === 'tool' &&
            item.toolCallId === id &&
            item.sourceKey === sourceKey,
        );
  if (id !== undefined && index < 0) {
    const candidates = previous.entries.flatMap((item, candidateIndex) =>
      item.kind === 'tool' &&
      item.toolCallId === id &&
      (sourceKey === undefined || item.sourceKey === undefined)
        ? [candidateIndex]
        : [],
    );
    if (candidates.length === 1) index = candidates[0] ?? -1;
  }
  const existing = previous.entries[index];
  if (existing?.kind === 'tool') {
    const resolvedSourceKey = sourceKey ?? existing.sourceKey;
    const adopted = existing.sourceKey !== resolvedSourceKey;
    if (entry.kind === 'call' && existing.call !== undefined && !adopted)
      return null;
    if (
      entry.kind === 'result' &&
      existing.result?.output === entry.result.output &&
      existing.result.isError === entry.result.isError &&
      !adopted
    )
      return null;
    const entries = [...previous.entries];
    entries[index] = {
      ...existing,
      sourceKey: resolvedSourceKey,
      ...(existing.call === undefined
        ? {}
        : { call: { ...existing.call, sourceKey: resolvedSourceKey } }),
      ...(existing.result === undefined
        ? {}
        : { result: { ...existing.result, sourceKey: resolvedSourceKey } }),
      ...(entry.kind === 'call'
        ? { call: { ...entry.call, sourceKey: resolvedSourceKey } }
        : { result: { ...entry.result, sourceKey: resolvedSourceKey } }),
    };
    return setActivity(state, taskId, previous, entries);
  }
  // A replay of a call the card already dropped stays dropped and uncounted.
  if (id !== undefined && isEvictedTool(previous.evictedKeys, sourceKey, id))
    return null;
  const replayKey = id === undefined ? eventId : undefined;
  if (replayKey !== undefined && previous.appliedEventIds.has(replayKey))
    return null;
  const tool: AgentTaskToolEntry = {
    kind: 'tool',
    sourceKey,
    ...(id === undefined ? {} : { toolCallId: id }),
    ...(entry.kind === 'call'
      ? { call: entry.call }
      : { result: entry.result }),
  };
  return setActivity(
    state,
    taskId,
    previous,
    [...previous.entries, tool],
    replayKey,
  );
}

/**
 * Fold one stream frame. `taskId` null admits a root frame, which only
 * Codex collaboration evidence uses; `turnKey` names the turn a frame without
 * its own source key belongs to.
 */
export function applyAgentTaskFrame(
  state: AgentTaskFoldState,
  taskId: string | null,
  frame: CloudWireFrame,
  eventId?: string,
  turnKey?: string,
): AgentTaskFoldState | null {
  const observed = frameCodexCollab(frame);
  const recorded =
    observed === undefined
      ? state
      : recordCodexCollab(
          state,
          taskId,
          observed.sourceKey ?? turnKey,
          observed.callId,
          observed.collab,
        );
  if (taskId === null) return recorded === state ? null : recorded;
  const folded = applyTaskFrame(recorded, taskId, frame, eventId);
  return folded ?? (recorded === state ? null : recorded);
}

function applyTaskFrame(
  state: AgentTaskFoldState,
  taskId: string,
  frame: CloudWireFrame,
  eventId?: string,
): AgentTaskFoldState | null {
  if (frame.type === 'message.start') {
    if (
      frame.turnId === undefined ||
      state.sourceKeysByTurnId.has(frame.turnId)
    )
      return null;
    const next = applyAgentTaskTurnIdentity(
      state,
      frame.turnId,
      frame.sourceKey,
    );
    return next === state ? null : next;
  }
  if (!state.tasks.has(taskId) && state.settled.has(taskId)) return null;
  const previous = state.activity.get(taskId) ?? EMPTY_ACTIVITY;
  if (frame.type === 'tool.call')
    return applyToolEntry(
      state,
      taskId,
      { kind: 'call', call: frame.call },
      eventId,
    );
  if (frame.type === 'tool.result')
    return applyToolEntry(
      state,
      taskId,
      { kind: 'result', result: frame.result },
      eventId,
    );
  if (frame.type === 'message.delta' || frame.type === 'message.reasoning') {
    const delta =
      frame.type === 'message.delta' ? frame.textDelta : frame.reasoningDelta;
    if (
      delta.length === 0 ||
      (eventId !== undefined && previous.appliedEventIds.has(eventId))
    )
      return null;
    const kind = frame.type === 'message.delta' ? 'text' : 'reasoning';
    const entries = [...previous.entries];
    const last = entries.at(-1);
    if (
      last?.kind === kind &&
      last.messageId === undefined &&
      last.sourceKey === frame.sourceKey
    )
      entries[entries.length - 1] = {
        ...last,
        ...textEntry(kind, last.text + delta, last.truncated),
      };
    else
      entries.push({ ...textEntry(kind, delta), sourceKey: frame.sourceKey });
    return setActivity(state, taskId, previous, entries, eventId);
  }
  if (
    frame.type === 'message.finish' &&
    frame.messageId !== undefined &&
    frame.contentBlocks !== undefined &&
    frame.contentBlocks.length > 0
  )
    return applyAgentTaskMessage(state, taskId, {
      id: frame.messageId,
      ...(frame.sourceKey === undefined ? {} : { sourceKey: frame.sourceKey }),
      contentBlocks: frame.contentBlocks,
    });
  if (frame.type === 'message.finish' && frame.finalText) {
    const entries = reconcileFinalText(
      previous.entries,
      frame.sourceKey,
      frame.finalText,
    );
    return entries === null
      ? null
      : setActivity(state, taskId, previous, entries);
  }
  if (frame.type === 'task.error') {
    const error: AgentTaskErrorEntry = {
      kind: 'error',
      text: frame.message,
      ...(frame.errorCode === undefined ? {} : { errorCode: frame.errorCode }),
      ...(frame.sourceKey === undefined ? {} : { sourceKey: frame.sourceKey }),
      ...(frame.occurredAtMs === undefined
        ? {}
        : { occurredAtMs: frame.occurredAtMs }),
    };
    const key = taskErrorKey(error);
    if (
      previous.evictedKeys.has(key) ||
      previous.entries.some(
        (entry) => entry.kind === 'error' && taskErrorKey(entry) === key,
      )
    )
      return null;
    return setActivity(state, taskId, previous, [...previous.entries, error]);
  }
  return null;
}

/** A task message as the stream delivers it: its stored row's identity. */
interface AgentTaskMessageRow {
  readonly id: string;
  readonly sourceKey?: string;
  readonly contentBlocks: readonly CloudCoreAssistantContentBlock[];
}

/**
 * Apply one task message from the stream in place: its blocks replace that
 * message's live text where it began and take its tool calls in block
 * order, exactly as the stored row folds on a reload. Entries of other
 * messages keep their places.
 */
function applyAgentTaskMessage(
  state: AgentTaskFoldState,
  taskId: string,
  row: AgentTaskMessageRow,
): AgentTaskFoldState | null {
  const previous = state.activity.get(taskId) ?? EMPTY_ACTIVITY;
  if (previous.appliedMessageIds.has(row.id)) return null;
  const toolIds = new Set(
    row.contentBlocks.flatMap((block) =>
      block.type === 'tool_call' ? [block.toolCallId] : [],
    ),
  );
  const ownTool = (entry: AgentTaskEntry): entry is AgentTaskToolEntry =>
    entry.kind === 'tool' &&
    entry.toolCallId !== undefined &&
    toolIds.has(entry.toolCallId) &&
    (entry.messageId === row.id ||
      entry.sourceKey === undefined ||
      row.sourceKey === undefined ||
      entry.sourceKey === row.sourceKey);
  const ownText = (entry: AgentTaskEntry): boolean =>
    (entry.kind === 'text' || entry.kind === 'reasoning') &&
    (entry.messageId === row.id ||
      (entry.messageId === undefined &&
        row.sourceKey !== undefined &&
        entry.sourceKey === row.sourceKey));
  const tools = new Map<string, AgentTaskToolEntry>();
  for (const entry of previous.entries)
    if (ownTool(entry) && entry.toolCallId !== undefined)
      tools.set(entry.toolCallId, entry);
  const durable: AgentTaskEntry[] = [];
  for (const [blockIndex, block] of row.contentBlocks.entries()) {
    if (block.type === 'tool_call') {
      const tool = tools.get(block.toolCallId);
      if (tool !== undefined) durable.push({ ...tool, messageId: row.id });
      continue;
    }
    const blockKey = `block:${blockIndex}`;
    if (
      block.text.length === 0 ||
      previous.evictedKeys.has(durableTextKey(row.id, blockKey))
    )
      continue;
    durable.push({
      ...textEntry(block.type, block.text),
      messageId: row.id,
      ...(row.sourceKey === undefined ? {} : { sourceKey: row.sourceKey }),
      blockKey,
    });
  }
  const entries: AgentTaskEntry[] = [];
  let placed = false;
  for (const entry of previous.entries) {
    const own =
      ownText(entry) ||
      (ownTool(entry) &&
        entry.toolCallId !== undefined &&
        tools.get(entry.toolCallId) === entry);
    if (!own) {
      entries.push(entry);
      continue;
    }
    if (!placed) entries.push(...durable);
    placed = true;
  }
  if (!placed) entries.push(...durable);
  return setActivity(
    state,
    taskId,
    {
      ...previous,
      appliedMessageIds: rememberEventId(previous.appliedMessageIds, row.id),
    },
    entries,
  );
}

/**
 * The text that follows `prior` segments in an authoritative final text, as
 * the root turn mapper reads it: `finalText` is either the whole message (its
 * segments joined with or without a blank line) or a replacement, such as a
 * recovered reply after a failed partial one.
 */
function finalTextTail(prior: readonly string[], finalText: string): string {
  if (prior.length === 0) return finalText;
  const separated = prior.join('\n\n');
  const compact = prior.join('');
  if (finalText === separated || finalText === compact) return '';
  if (finalText.startsWith(`${separated}\n\n`))
    return finalText.slice(separated.length + 2);
  if (finalText.startsWith(compact)) return finalText.slice(compact.length);
  return finalText;
}

/**
 * Apply a task `message.finish` frame's final text. The live text segments of
 * that message keep their place around its tool calls; the segment after the
 * last tool call becomes the text the final text adds after the earlier
 * segments. Null when nothing changes, or when a durable row already holds
 * the message.
 */
function reconcileFinalText(
  entries: readonly AgentTaskEntry[],
  sourceKey: string | undefined,
  finalText: string,
): AgentTaskEntry[] | null {
  const sameSource = (entry: AgentTaskEntry): boolean =>
    entry.kind === 'text' && entry.sourceKey === sourceKey;
  if (entries.some((entry) => sameSource(entry) && entry.messageId))
    return null;
  const segments = entries.flatMap((entry, index) =>
    sameSource(entry) && entry.kind === 'text' ? [{ entry, index }] : [],
  );
  const lastTool = entries.findLastIndex((entry) => entry.kind === 'tool');
  const trailing = segments.at(-1);
  const current =
    trailing !== undefined && trailing.index > lastTool ? trailing : undefined;
  const prior = segments
    .filter((segment) => segment !== current)
    .map((segment) => segment.entry.text);
  const text = finalTextTail(prior, finalText);
  const next = [...entries];
  if (current === undefined) {
    if (text.length === 0) return null;
    next.push({ ...textEntry('text', text), sourceKey, reconciled: true });
    return next;
  }
  if (current.entry.kind !== 'text' || current.entry.text === text) return null;
  if (text.length === 0) next.splice(current.index, 1);
  else
    next[current.index] = {
      ...current.entry,
      ...textEntry('text', text),
      reconciled: true,
    };
  return next;
}

function applyAgentTaskMessages(
  state: AgentTaskFoldState,
  taskId: string,
  rows: readonly CloudCoreMessage[],
): AgentTaskFoldState {
  if (!state.tasks.has(taskId) && state.settled.has(taskId)) return state;
  const previous = state.activity.get(taskId) ?? EMPTY_ACTIVITY;
  const messageIds = new Set(rows.map((row) => row.id));
  const durableSources = new Set(
    rows.flatMap((row) => (row.sourceKey === undefined ? [] : [row.sourceKey])),
  );
  const lastRowBySource = new Map(rows.map((row) => [row.sourceKey, row]));
  const remaining = previous.entries.filter(
    (entry) =>
      entry.kind === 'tool' ||
      entry.kind === 'error' ||
      (!messageIds.has(entry.messageId ?? '') &&
        !(
          entry.reconciled &&
          entry.sourceKey !== undefined &&
          durableSources.has(entry.sourceKey)
        )),
  );
  const position = new Map(
    previous.entries.map((entry, index) => [entry, index]),
  );
  const rowPosition = new Map<string, number>();
  for (const [index, entry] of previous.entries.entries())
    if (entry.messageId !== undefined && !rowPosition.has(entry.messageId))
      rowPosition.set(entry.messageId, index);
  const entries: AgentTaskEntry[] = [];
  let appliedMessageIds = previous.appliedMessageIds;
  for (const row of rows) {
    const rowStart = entries.length;
    let firstConsumed = rowPosition.get(row.id) ?? Number.POSITIVE_INFINITY;
    const consume = (entry: AgentTaskEntry): void => {
      firstConsumed = Math.min(
        firstConsumed,
        position.get(entry) ?? Number.POSITIVE_INFINITY,
      );
    };
    const appendText = (
      kind: AgentTaskTextEntry['kind'],
      text: string,
      blockKey: string,
    ): void => {
      // Text the card already dropped stays dropped and uncounted.
      if (previous.evictedKeys.has(durableTextKey(row.id, blockKey))) return;
      const durable = {
        ...textEntry(kind, text),
        messageId: row.id,
        sourceKey: row.sourceKey,
        blockKey,
      };
      entries.push(durable);
      if (previous.appliedMessageIds.has(row.id)) return;
      const index = remaining.findIndex(
        (entry) =>
          entry.kind === kind &&
          entry.messageId === undefined &&
          (entry.sourceKey === undefined ||
            row.sourceKey === undefined ||
            entry.sourceKey === row.sourceKey) &&
          (durable.text.startsWith(entry.text) ||
            entry.text.startsWith(durable.text)),
      );
      const live = remaining[index];
      if (live === undefined || live.kind === 'tool') return;
      consume(live);
      if (live.text.length > durable.text.length) {
        const rest = { ...live, text: live.text.slice(durable.text.length) };
        position.set(rest, position.get(live) ?? Number.POSITIVE_INFINITY);
        remaining[index] = rest;
      } else remaining.splice(index, 1);
    };
    if (row.contentBlocks && row.contentBlocks.length > 0) {
      for (const [blockIndex, block] of row.contentBlocks.entries()) {
        if (block.type === 'tool_call') {
          const index = remaining.findIndex(
            (entry) =>
              entry.kind === 'tool' &&
              entry.toolCallId === block.toolCallId &&
              (entry.messageId === row.id || entry.sourceKey === row.sourceKey),
          );
          const tool = remaining[index];
          if (tool?.kind === 'tool') {
            consume(tool);
            entries.push({ ...tool, messageId: row.id, turnId: row.turnId });
            remaining.splice(index, 1);
          }
        } else if (block.text.length > 0)
          appendText(block.type, block.text, `block:${blockIndex}`);
      }
    } else {
      if (row.reasoningText)
        appendText('reasoning', row.reasoningText, 'reasoning');
      if (row.text) appendText('text', row.text, 'text');
    }
    const earlierErrors = remaining.filter(
      (entry) =>
        entry.kind === 'error' &&
        (entry.sourceKey === undefined ||
          !durableSources.has(entry.sourceKey)) &&
        (entry.occurredAtMs === undefined
          ? (position.get(entry) ?? Number.POSITIVE_INFINITY) < firstConsumed
          : entry.occurredAtMs < row.createdAtMs),
    );
    if (earlierErrors.length > 0) {
      entries.splice(rowStart, 0, ...earlierErrors);
      for (const error of earlierErrors)
        remaining.splice(remaining.indexOf(error), 1);
    }
    if (
      row.sourceKey !== undefined &&
      lastRowBySource.get(row.sourceKey) === row
    ) {
      for (let index = 0; index < remaining.length; ) {
        const entry = remaining[index];
        if (entry.kind === 'error' && entry.sourceKey === row.sourceKey) {
          entries.push(entry);
          remaining.splice(index, 1);
        } else index++;
      }
    }
    appliedMessageIds = rememberEventId(appliedMessageIds, row.id);
  }
  entries.push(...remaining);
  return setActivity(
    state,
    taskId,
    { ...previous, appliedMessageIds },
    entries,
  );
}

export function agentTaskFoldFromHistory(input: {
  readonly base?: AgentTaskFoldState;
  readonly toolActivity: readonly CloudCoreToolActivity[];
  readonly messages: readonly CloudCoreMessage[];
  readonly taskErrors?: readonly CloudAgentTaskError[];
}): AgentTaskFoldState {
  let fold = input.base ?? EMPTY_AGENT_TASK_FOLD;
  // A task message's key is its task stream key, not its turn's.
  for (const message of input.messages)
    if (message.taskId === undefined)
      fold = applyAgentTaskTurnIdentity(
        fold,
        message.turnId,
        message.sourceKey,
      );
  for (const entry of input.toolActivity) {
    if (entry.kind === 'call')
      for (const task of [
        ...(entry.call.agentTask === undefined ? [] : [entry.call.agentTask]),
        ...(entry.call.agentTasks ?? []),
      ])
        fold = applyAgentTaskUpsert(fold, task, entry.call.sourceKey) ?? fold;
    const tool = entry.kind === 'call' ? entry.call : entry.result;
    if (tool.taskId !== undefined)
      fold = applyToolEntry(fold, tool.taskId, entry) ?? fold;
    if (tool.codexCollab !== undefined && tool.toolCallId !== undefined)
      fold = recordCodexCollab(
        fold,
        tool.taskId ?? null,
        tool.sourceKey,
        tool.toolCallId,
        tool.codexCollab,
      );
  }
  for (const error of input.taskErrors ?? [])
    fold =
      applyAgentTaskFrame(fold, error.taskId, {
        type: 'task.error',
        ...error,
      }) ?? fold;
  fold = restampLiveCodexTasks(fold);
  const grouped = new Map<string, CloudCoreMessage[]>();
  for (const message of input.messages) {
    if (message.taskId === undefined) continue;
    const rows = grouped.get(message.taskId) ?? [];
    rows.push(message);
    grouped.set(message.taskId, rows);
  }
  for (const [taskId, rows] of grouped)
    fold = applyAgentTaskMessages(
      fold,
      taskId,
      rows.sort(
        (a, b) =>
          (a.sequence ?? 0) - (b.sequence ?? 0) ||
          a.createdAtMs - b.createdAtMs,
      ),
    );
  return fold;
}

function rootTask(
  state: AgentTaskFoldState,
  taskId: string,
): AgentTaskCardRef | undefined {
  const visited = new Set<string>();
  let id = taskId;
  for (let depth = 0; depth <= AGENT_TASK_MAX_DEPTH; depth++) {
    if (visited.has(id)) return undefined;
    visited.add(id);
    const task = state.tasks.get(id) ?? state.settled.get(id)?.task;
    if (!task) return undefined;
    if (task.parentTaskId === null) return task;
    id = task.parentTaskId;
  }
  return undefined;
}
export function rootSpawnToolCallId(
  state: AgentTaskFoldState,
  taskId: string,
): string | undefined {
  return rootTask(state, taskId)?.spawnToolCallId ?? undefined;
}
export function rootSpawnTurnKey(
  state: AgentTaskFoldState,
  taskId: string,
): string | undefined {
  const task = rootTask(state, taskId);
  return task === undefined
    ? undefined
    : agentTaskTurnIdentity(
        state.taskSourceKeys.get(task.taskId) ??
          state.settled.get(task.taskId)?.sourceKey,
        task.spawnTurnId,
        state.sourceKeysByTurnId,
      );
}

interface SpawnCall {
  readonly toolUseId: string;
  readonly toolName: string;
  readonly input: string;
  readonly result?: { readonly output: string; readonly isError: boolean };
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function spawnCallOfPart(part: RemoteControlChatPart): SpawnCall | undefined {
  if (part.kind !== 'tool_use' || !isRecord(part.data)) return undefined;
  const { toolUseId, toolName, input, result } = part.data;
  if (
    typeof toolUseId !== 'string' ||
    !toolUseId ||
    typeof toolName !== 'string' ||
    !isAgentSpawnToolName(toolName) ||
    typeof input !== 'string'
  )
    return undefined;
  return {
    toolUseId,
    toolName,
    input,
    ...(isRecord(result) &&
    typeof result.output === 'string' &&
    typeof result.isError === 'boolean'
      ? { result: { output: result.output, isError: result.isError } }
      : {}),
  };
}
export function isAgentSpawnPart(part: RemoteControlChatPart): boolean {
  return (
    part.kind === 'tool_use' &&
    isRecord(part.data) &&
    typeof part.data.toolName === 'string' &&
    isAgentSpawnToolName(part.data.toolName) &&
    typeof part.data.toolUseId === 'string' &&
    part.data.toolUseId.length > 0
  );
}
const projectedPartsCache = new WeakMap<
  readonly RemoteControlChatPart[],
  {
    fold: AgentTaskFoldState;
    turnKey?: string;
    result: readonly RemoteControlChatPart[];
  }
>();
export function projectAgentParts(
  parts: readonly RemoteControlChatPart[],
  fold: AgentTaskFoldState,
  turnKey?: string,
): readonly RemoteControlChatPart[] {
  const cached = projectedPartsCache.get(parts);
  if (cached?.fold === fold && cached.turnKey === turnKey) return cached.result;
  let changed = false;
  const projected = parts.flatMap((part): RemoteControlChatPart[] => {
    if (isFoldedFollowUpPart(fold, part, null, turnKey)) {
      changed = true;
      return [];
    }
    const spawn = spawnCallOfPart(part);
    const agent =
      spawn === undefined
        ? undefined
        : agentPart(fold, spawn, null, 1, turnKey);
    if (agent === undefined) return [part];
    changed = true;
    return [agent];
  });
  const result = changed ? projected : parts;
  projectedPartsCache.set(parts, { fold, turnKey, result });
  return result;
}
function agentPart(
  fold: AgentTaskFoldState,
  spawn: SpawnCall,
  scopeTaskId: string | null,
  depth: number,
  turnKey?: string,
): RemoteControlChatPart | undefined {
  const idFor = (key: string): string | undefined =>
    fold.spawnIndex.get(key) ?? fold.settledSpawnIndex.get(key);
  const refFor = (id: string | undefined): AgentTaskCardRef | undefined =>
    id === undefined
      ? undefined
      : (fold.tasks.get(id) ?? fold.settled.get(id)?.task);
  const latestId = idFor(agentTaskSpawnKey(scopeTaskId, spawn.toolUseId));
  const latest = refFor(latestId);
  const fallback =
    latest?.spawnTurnId == null &&
    latestId !== undefined &&
    !fold.taskSourceKeys.has(latestId) &&
    fold.settled.get(latestId)?.sourceKey === undefined
      ? latestId
      : undefined;
  const taskId =
    idFor(
      agentTaskSpawnKey(
        scopeTaskId,
        spawn.toolUseId,
        agentTaskTurnIdentity(undefined, turnKey, fold.sourceKeysByTurnId),
      ),
    ) ?? (scopeTaskId !== null && turnKey === undefined ? latestId : fallback);
  const task = refFor(taskId);
  if (task === undefined || task.kind !== 'subagent') return undefined;
  if (
    (spawn.toolName === 'spawnAgent' || spawn.toolName === 'spawn_agent') &&
    task.harness !== 'CLAUDE_CODE'
  )
    return codexAgentPart(fold, spawn, task, scopeTaskId, depth, turnKey);
  return claudeAgentPart(fold, spawn, task, depth);
}

/** A root or child tool part whose Codex follow-up folds into a card. */
function isFoldedFollowUpPart(
  fold: AgentTaskFoldState,
  part: RemoteControlChatPart,
  scopeTaskId: string | null,
  turnKey: string | undefined,
): boolean {
  if (
    (part.kind !== 'tool_use' && part.kind !== 'tool_result') ||
    !isRecord(part.data) ||
    fold.codex.records.size === 0
  )
    return false;
  const { toolUseId, toolName } = part.data;
  if (typeof toolUseId !== 'string' || toolUseId.length === 0) return false;
  if (
    part.kind === 'tool_use' &&
    (typeof toolName !== 'string' || !CODEX_FOLLOW_UP_TOOLS.has(toolName))
  )
    return false;
  return codexFollowUpTaskIds(fold, scopeTaskId, toolUseId, turnKey).length > 0;
}
/**
 * A card's child tool id under a task namespace. One Codex card can hold
 * several receivers' activity, and Codex item ids are unique only per thread,
 * so sibling ids are namespaced by task before the shared display fold pairs
 * calls with results by id.
 */
function namespacedToolId(taskId: string, id: string): string {
  return `task:${taskId}\u0000${id}`;
}

/**
 * How a Codex task's rows read on desktop: its shell calls are `command`
 * rows, and a failure ends its rows with an `Error:` row. A usage-limit
 * failure shows a banner on desktop instead, so it adds no row.
 */
interface CodexChildRows {
  /** The task's settled failure, for a Core that sends no failure event. */
  readonly failure?: { readonly code?: string; readonly message: string };
}

const USAGE_LIMIT_ERROR_CODES: ReadonlySet<string> = new Set([
  'usage_limit',
  'usageLimitExceeded',
]);

function failureRowText(error: {
  readonly code?: string;
  readonly message: string;
}): string | undefined {
  return error.code !== undefined && USAGE_LIMIT_ERROR_CODES.has(error.code)
    ? undefined
    : `Error: ${error.message}`;
}

/** A failed Codex task's error, read from its row when Core sends no event. */
function codexFailure(
  task: AgentTaskCardRef,
): CodexChildRows['failure'] | undefined {
  return task.status === 'failed' && task.error?.message
    ? { code: task.error.code, message: task.error.message }
    : undefined;
}

function childRows(
  activity: AgentTaskActivity,
  link: { parentToolUseId: string } | { parentBlockId: string },
  rowPrefix: string,
  namespaceTaskId?: string,
  codex?: CodexChildRows,
): PersistedChatMessage[] {
  const counts = new Map<string, number>();
  for (const entry of activity.entries)
    if (entry.kind === 'tool' && entry.toolCallId !== undefined)
      counts.set(entry.toolCallId, (counts.get(entry.toolCallId) ?? 0) + 1);
  const rows = activity.entries.flatMap(
    (entry, index): PersistedChatMessage[] => {
      const blocks: PersistedChatBlock[] = [];
      if (entry.kind === 'error') {
        const text =
          codex === undefined
            ? undefined
            : failureRowText({
                ...(entry.errorCode === undefined
                  ? {}
                  : { code: entry.errorCode }),
                message: entry.text,
              });
        return text === undefined
          ? []
          : [
              {
                id: `${rowPrefix}:${index}`,
                role: 'system',
                timestamp: 0,
                blocks: [{ type: 'text', text }],
                ...link,
              },
            ];
      }
      if (entry.kind === 'text' || entry.kind === 'reasoning') {
        if (!entry.text) return [];
        blocks.push({
          type: entry.kind === 'text' ? 'text' : 'thinking',
          text: entry.truncated ? `${entry.text}\n\n[truncated]` : entry.text,
        });
      } else if (entry.kind === 'tool' && entry.call) {
        const rawId = entry.call.toolCallId ?? `${rowPrefix}:tool:${index}`;
        const identity = entry.sourceKey ?? entry.turnId ?? entry.messageId;
        const turnScoped =
          identity !== undefined && (counts.get(rawId) ?? 0) > 1
            ? `${identity}\u0000${rawId}`
            : rawId;
        const id =
          namespaceTaskId === undefined
            ? turnScoped
            : namespacedToolId(namespaceTaskId, turnScoped);
        const call =
          codex === undefined
            ? { toolName: entry.call.toolName, input: entry.call.input }
            : codexToolCall(entry.call.toolName, entry.call.input);
        blocks.push({
          type: 'tool_use',
          toolUseId: id,
          toolName: call.toolName,
          input: call.input,
        });
        if (entry.result)
          blocks.push({
            type: 'tool_result',
            toolUseId: id,
            toolName: call.toolName,
            output: entry.result.output,
            isError: entry.result.isError,
          });
      } else return [];
      return [
        {
          id: `${rowPrefix}:${index}`,
          role: 'assistant',
          timestamp: 0,
          blocks,
          ...link,
        },
      ];
    },
  );
  const fallback =
    codex?.failure === undefined ||
    activity.entries.some((entry) => entry.kind === 'error')
      ? undefined
      : failureRowText(codex.failure);
  if (fallback !== undefined)
    rows.push({
      id: `${rowPrefix}:failure`,
      role: 'system',
      timestamp: 0,
      blocks: [{ type: 'text', text: fallback }],
      ...link,
    });
  return rows;
}
function terminalTask(task: AgentTaskCardRef | undefined): boolean {
  return isAgentTaskCardTerminal(task);
}
function claudeAgentPart(
  fold: AgentTaskFoldState,
  spawn: SpawnCall,
  task: AgentTaskCardRef | undefined,
  depth: number,
): RemoteControlChatPart | undefined {
  const activity =
    task === undefined ? undefined : fold.activity.get(task.taskId);
  const deep = depth > AGENT_TASK_MAX_DEPTH;
  const blocks: PersistedChatBlock[] = [
    {
      type: 'tool_use',
      toolUseId: spawn.toolUseId,
      toolName: spawn.toolName,
      input: spawn.input,
    },
  ];
  if (spawn.result)
    blocks.push({
      type: 'tool_result',
      toolUseId: spawn.toolUseId,
      toolName: spawn.toolName,
      output: spawn.result.output,
      isError: spawn.result.isError,
    });
  const rows: PersistedChatMessage[] = [
    { id: 'spawn', role: 'assistant', timestamp: 0, blocks },
    ...(deep || activity === undefined
      ? []
      : childRows(
          activity,
          { parentToolUseId: spawn.toolUseId },
          spawn.toolUseId,
        )),
  ];
  const block = mergeToolResults(rows)[0]?.blocks[0];
  if (block?.type !== 'agent') return undefined;
  const displayResult = block.taskOutputResult ?? block.result;
  const { result, isRunning, isError, background } = agentTaskCardState({
    task,
    result: displayResult,
    runInBackground: block.runInBackground,
  });
  const omitted =
    (activity?.omitted ?? 0) + (deep ? (activity?.entries.length ?? 0) : 0);
  const usage = agentUsage(task, activity);
  const data: RemoteControlChatAgentBlockData = {
    provider: 'claude',
    toolUseId: spawn.toolUseId,
    subagentType: block.subagentType,
    description: block.description,
    prompt: block.prompt,
    runInBackground: background,
    ...(result === undefined ? {} : { result }),
    ...(isRunning ? { isRunning: true } : {}),
    ...(isError ? { isError: true } : {}),
    ...(usage === undefined ? {} : { usage }),
    subBlocks: block.subBlocks.flatMap((sub) =>
      subBlockParts(
        sub,
        fold,
        task === undefined ? [] : [task.taskId],
        depth + 1,
      ),
    ),
    ...(omitted > 0
      ? { subBlocksTruncated: true, omittedSubBlocks: omitted }
      : {}),
    ...(task === undefined ? {} : agentTaskCardFields(task)),
  };
  return { kind: 'agent', data };
}
function codexAgentPart(
  fold: AgentTaskFoldState,
  spawn: SpawnCall,
  task: AgentTaskCardRef,
  scopeTaskId: string | null,
  depth: number,
  turnKey: string | undefined,
): RemoteControlChatPart | undefined {
  const codex = fold.codex;
  const recordKey = findCodexRecordKey(
    fold,
    scopeTaskId,
    spawn.toolUseId,
    turnKey,
  );
  const record =
    recordKey === undefined ? undefined : codex.records.get(recordKey);
  const fromPart = readCodexCollabEvidence('spawnAgent', spawn.input);
  const fromResult =
    spawn.result === undefined
      ? undefined
      : readCodexCollabEvidence('spawnAgent', spawn.result.output);
  const evidence =
    record?.collab ??
    (fromResult === undefined
      ? fromPart
      : mergeCodexCollab(fromPart, fromResult));
  const group = codexSpawnGroup(fold, task, evidence?.receiverThreadIds ?? []);
  const receiverThreadIds =
    evidence !== undefined && evidence.receiverThreadIds.length > 0
      ? [...evidence.receiverThreadIds]
      : group.flatMap((member) =>
          member.native.threadId === undefined ? [] : [member.native.threadId],
        );
  const receivers = new Set(receiverThreadIds);
  const taskForThread = (thread: string): AgentTaskCardRef | undefined => {
    const id = codex.threadTasks.get(thread);
    return id === undefined ? undefined : refOf(fold, id);
  };

  // Evidence in order: the spawn itself, the follow-ups that name one of its
  // receivers, and each receiver task's accepted lifecycle transitions.
  const observations: {
    readonly seq: number;
    readonly status?: string;
    readonly states: Readonly<Record<string, CodexAgentState>>;
    readonly receiverAgents?: Readonly<Record<string, CodexAgentReceiver>>;
  }[] = [];
  if (evidence !== undefined)
    observations.push({
      seq: record?.seq ?? 0,
      ...(evidence.status === undefined ? {} : { status: evidence.status }),
      states: evidence.agentsStates,
      ...(evidence.receiverAgents === undefined
        ? {}
        : { receiverAgents: evidence.receiverAgents }),
    });
  const seen = new Set<string>(recordKey === undefined ? [] : [recordKey]);
  for (const thread of receiverThreadIds)
    for (const key of codex.byReceiver.get(thread) ?? []) {
      const followUp = codex.records.get(key);
      if (
        seen.has(key) ||
        followUp === undefined ||
        followUp.collab.tool === 'spawnAgent'
      )
        continue;
      seen.add(key);
      observations.push({
        seq: followUp.seq,
        ...(followUp.collab.status === undefined
          ? {}
          : { status: followUp.collab.status }),
        states: followUp.collab.agentsStates,
        ...(followUp.collab.receiverAgents === undefined
          ? {}
          : { receiverAgents: followUp.collab.receiverAgents }),
      });
    }
  for (const member of group) {
    const lifecycle = codex.lifecycle.get(member.taskId);
    if (lifecycle !== undefined)
      observations.push({
        seq: lifecycle.seq,
        status: lifecycle.status,
        states: {},
      });
  }
  observations.sort((left, right) => left.seq - right.seq);
  let status: string | undefined;
  const agentsStates: Record<string, CodexAgentState> = {};
  let receiverAgents: Readonly<Record<string, CodexAgentReceiver>> | undefined;
  for (const observation of observations) {
    if (observation.status !== undefined) status = observation.status;
    for (const [thread, state] of Object.entries(observation.states))
      if (receivers.has(thread)) agentsStates[thread] = state;
    receiverAgents = mergeCodexReceivers(
      receiverAgents,
      observation.receiverAgents,
    );
  }
  const agents: Record<string, CodexAgentReceiver> = {};
  for (const thread of receiverThreadIds) {
    const member = taskForThread(thread);
    const state = codexReceiverState(agentsStates[thread], member);
    if (state === undefined) delete agentsStates[thread];
    else agentsStates[thread] = state;
    const known = { ...receiverAgents?.[thread], ...codexTaskIdentity(member) };
    if (Object.keys(known).length > 0) agents[thread] = known;
  }
  status ??= group.some((member) => !terminalTask(member))
    ? 'inProgress'
    : group.some(
          (member) => member.status === 'failed' || member.status === 'lost',
        )
      ? 'failed'
      : 'completed';

  const parent = scopeTaskId === null ? undefined : refOf(fold, scopeTaskId);
  const rootThreadId = codexRootThreadId(group);
  const senderThreadId =
    evidence?.senderThreadId ??
    (scopeTaskId === null ? rootThreadId : parent?.native.threadId) ??
    '';
  const model = evidence?.model ?? task.model?.id;
  const reasoningEffort =
    evidence?.reasoningEffort ?? task.thinkingEffort ?? undefined;
  const agentBlockId = `codex-agent-${spawn.toolUseId}`;
  const persisted: CodexAgentCallBlock = {
    type: 'codex_agent_call',
    agentBlockId,
    callId: spawn.toolUseId,
    tool: 'spawnAgent',
    status,
    senderThreadId,
    receiverThreadIds,
    prompt: evidence?.prompt ?? task.prompt ?? '',
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    agentsStates,
    ...(Object.keys(agents).length > 0 ? { receiverAgents: agents } : {}),
  };
  const deep = depth > AGENT_TASK_MAX_DEPTH;
  const singleton = group.length === 1 ? group[0] : undefined;
  const rows: PersistedChatMessage[] = [
    { id: 'spawn', role: 'assistant', timestamp: 0, blocks: [persisted] },
  ];
  let omitted = 0;
  const memberRows = new Map<string, PersistedChatMessage[]>();
  for (const member of group) {
    const failure = codexFailure(member);
    const activity =
      fold.activity.get(member.taskId) ??
      (failure === undefined ? undefined : EMPTY_ACTIVITY);
    if (activity === undefined) continue;
    omitted += activity.omitted + (deep ? activity.entries.length : 0);
    if (deep) continue;
    const own = childRows(
      activity,
      { parentBlockId: agentBlockId },
      singleton === undefined
        ? `${spawn.toolUseId}\u0000${member.taskId}`
        : spawn.toolUseId,
      singleton === undefined ? member.taskId : undefined,
      failure === undefined ? {} : { failure },
    );
    rows.push(...own);
    memberRows.set(member.taskId, own);
  }
  const display = mergeToolResults(rows)[0]?.blocks[0];
  if (display?.type !== 'codex_agent') return undefined;
  const subBlocksOf = (
    blocks: readonly DisplayBlock[],
    scope: readonly string[],
  ): RemoteControlChatPart[] =>
    blocks.flatMap((sub) => subBlockParts(sub, fold, scope, depth + 1));
  // A multi-receiver card also keeps each receiver's own rows, so that
  // receiver's chat holds only its thread, as desktop's does.
  const receiverSubBlocks: Record<string, RemoteControlChatPart[]> = {};
  if (singleton === undefined)
    for (const member of group) {
      const thread = member.native.threadId;
      const own = memberRows.get(member.taskId);
      if (thread === undefined || own === undefined) continue;
      const narrowed = mergeToolResults([
        {
          id: 'spawn',
          role: 'assistant',
          timestamp: 0,
          blocks: [{ ...persisted, receiverThreadIds: [thread] }],
        },
        ...own,
      ])[0]?.blocks[0];
      if (narrowed?.type === 'codex_agent')
        receiverSubBlocks[thread] = subBlocksOf(narrowed.subBlocks, [
          member.taskId,
        ]);
    }
  const receiverTimes: Record<
    string,
    { startedAt?: number; settledAt?: number }
  > = {};
  for (const member of group) {
    const thread = member.native.threadId;
    if (thread === undefined || member.startedAtMs === null) continue;
    receiverTimes[thread] = {
      startedAt: member.startedAtMs,
      ...(member.completedAtMs === null || !terminalTask(member)
        ? {}
        : { settledAt: member.completedAtMs }),
    };
  }
  const { running, error } = codexAgentState(display);
  const usage =
    singleton === undefined
      ? undefined
      : agentUsage(
          singleton,
          fold.activity.get(singleton.taskId),
          (entry) =>
            entry.toolCallId !== undefined &&
            codexFollowUpTaskIds(
              fold,
              singleton.taskId,
              entry.toolCallId,
              entry.sourceKey ?? entry.turnId,
            ).length > 0,
        );
  const data: RemoteControlChatAgentBlockData = {
    provider: 'codex',
    toolUseId: spawn.toolUseId,
    subagentType: display.displayName,
    description: display.description,
    prompt: display.prompt,
    runInBackground: false,
    ...(running ? { isRunning: true } : {}),
    ...(error ? { isError: true } : {}),
    ...(display.model === undefined ? {} : { model: display.model }),
    ...(display.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: display.reasoningEffort }),
    ...(usage === undefined ? {} : { usage }),
    subBlocks: subBlocksOf(
      display.subBlocks,
      group.map((member) => member.taskId),
    ),
    ...(Object.keys(receiverSubBlocks).length > 0 ? { receiverSubBlocks } : {}),
    ...(Object.keys(receiverTimes).length > 0 ? { receiverTimes } : {}),
    ...(omitted > 0
      ? { subBlocksTruncated: true, omittedSubBlocks: omitted }
      : {}),
    agentBlockId,
    callId: spawn.toolUseId,
    tool: 'spawnAgent',
    status: display.status,
    senderThreadId: display.senderThreadId,
    receiverThreadIds: [...display.receiverThreadIds],
    displayName: display.displayName,
    agentsStates: display.agentsStates,
    ...(persisted.receiverAgents === undefined
      ? {}
      : { receiverAgents: persisted.receiverAgents }),
    ...(rootThreadId === undefined ? {} : { codexRootThreadId: rootThreadId }),
    ...(singleton === undefined
      ? codexGroupCreatedAt(group)
      : agentTaskCardFields(singleton)),
  };
  return { kind: 'agent', data };
}

/** A multi-receiver card's spawn time: its earliest receiver task's creation. */
function codexGroupCreatedAt(
  group: readonly AgentTaskCardRef[],
): Pick<RemoteControlChatAgentBlockData, 'createdAt'> {
  const times = group.flatMap((member) =>
    member.createdAtMs === null ? [] : [member.createdAtMs],
  );
  return times.length === 0 ? {} : { createdAt: Math.min(...times) };
}

/**
 * Every Codex task one scoped spawn created: the indexed task and the known
 * tasks of the spawn's receiver threads that share its spawn and parent.
 */
function codexSpawnGroup(
  fold: AgentTaskFoldState,
  task: AgentTaskCardRef,
  receiverThreadIds: readonly string[],
): AgentTaskCardRef[] {
  const group = new Map<string, AgentTaskCardRef>([[task.taskId, task]]);
  for (const thread of receiverThreadIds) {
    const id = fold.codex.threadTasks.get(thread);
    const member = id === undefined ? undefined : refOf(fold, id);
    if (
      member !== undefined &&
      member.kind === 'subagent' &&
      member.spawnToolCallId === task.spawnToolCallId &&
      member.parentTaskId === task.parentTaskId
    )
      group.set(member.taskId, member);
  }
  const order = (member: AgentTaskCardRef): number => {
    const index =
      member.native.threadId === undefined
        ? -1
        : receiverThreadIds.indexOf(member.native.threadId);
    return index < 0 ? receiverThreadIds.length : index;
  };
  return [...group.values()].sort((left, right) => order(left) - order(right));
}

/** The session's root thread the group's tasks agree on, if any. */
function codexRootThreadId(
  group: readonly AgentTaskCardRef[],
): string | undefined {
  const roots = new Set(
    group.flatMap((member) =>
      member.native.rootThreadId === undefined
        ? []
        : [member.native.rootThreadId],
    ),
  );
  return roots.size === 1 ? [...roots][0] : undefined;
}

type CodexStateClass = 'live' | 'completed' | 'failed' | 'interrupted';

function codexStateClass(status: string): CodexStateClass | undefined {
  switch (status) {
    case 'pendingInit':
    case 'running':
      return 'live';
    case 'completed':
      return 'completed';
    case 'errored':
    case 'notFound':
      return 'failed';
    case 'interrupted':
    case 'shutdown':
    case 'cancelled':
      return 'interrupted';
    default:
      return undefined;
  }
}

/** A task lifecycle as the Codex receiver state it corresponds to. */
function codexTaskState(status: CloudAgentTask['status']): string | undefined {
  switch (status) {
    case 'pending':
      return 'pendingInit';
    case 'running':
      return 'running';
    case 'completed':
      return 'completed';
    case 'failed':
    case 'lost':
      return 'errored';
    case 'interrupted':
    case 'cancelled':
      return 'shutdown';
    default:
      return undefined;
  }
}

/**
 * A receiver's native state with its task's current lifecycle laid over it,
 * so stale collaboration evidence cannot undo a newer task state such as a
 * reopen. Native evidence that agrees with the task's liveness is kept with
 * its message, including a settled detail such as `shutdown` after a close;
 * a failure on either side is never hidden. A waiting or unknown task leaves
 * native evidence as it is.
 */
function codexReceiverState(
  native: CodexAgentState | undefined,
  task: AgentTaskCardRef | undefined,
): CodexAgentState | undefined {
  if (task === undefined) return native;
  if (task.status === 'waiting') return native ?? { status: 'running' };
  const mapped = codexTaskState(task.status);
  if (mapped === undefined) return native;
  // Only a failure's message is filled in: it is the tree node's error.
  const fill =
    codexStateClass(mapped) === 'failed' ? task.error?.message : undefined;
  const nativeClass =
    native === undefined ? undefined : codexStateClass(native.status);
  if (native !== undefined && nativeClass === undefined) return native;
  const taskClass = codexStateClass(mapped);
  const agrees =
    nativeClass === taskClass ||
    (nativeClass !== 'live' &&
      nativeClass !== 'failed' &&
      taskClass !== 'live' &&
      taskClass !== 'failed');
  if (native !== undefined && agrees)
    return native.message == null && fill !== undefined
      ? { ...native, message: fill }
      : native;
  return { status: mapped, ...(fill === undefined ? {} : { message: fill }) };
}

/**
 * A receiver's identity from its task. The runner titles a task with the
 * agent path's last segment until Codex reports a nickname, so a title equal
 * to that segment, or a legacy path-shaped title, is not a nickname.
 */
function codexTaskIdentity(
  task: AgentTaskCardRef | undefined,
): CodexAgentReceiver {
  if (task === undefined) return {};
  const agentPath = task.native.agentPath;
  const pathName = agentPath?.split('/').filter(Boolean).pop();
  const nickname =
    task.title !== null &&
    task.title !== pathName &&
    task.title !== agentPath &&
    !task.title.startsWith('/')
      ? task.title
      : undefined;
  return {
    ...(nickname === undefined ? {} : { nickname }),
    ...(task.subagentType === null ? {} : { role: task.subagentType }),
    ...(agentPath === undefined ? {} : { agentPath }),
    ...(task.model === null ? {} : { model: task.model.id }),
    ...(task.thinkingEffort === null
      ? {}
      : { reasoningEffort: task.thinkingEffort }),
  };
}
function subBlockParts(
  block: DisplayBlock,
  fold: AgentTaskFoldState,
  scopeTaskIds: readonly string[],
  depth: number,
): RemoteControlChatPart[] {
  if (block.type === 'text')
    return block.text ? [{ kind: 'text', data: { text: block.text } }] : [];
  if (block.type === 'thinking') return [reasoningPart(block.text)];
  const spawn = subBlockCall(block, fold, scopeTaskIds);
  if (spawn === undefined) return [];
  const spawnTool = isAgentSpawnToolName(spawn.toolName);
  if (spawnTool || CODEX_FOLLOW_UP_TOOLS.has(spawn.toolName)) {
    const located = locateChildTool(fold, scopeTaskIds, spawn.toolUseId);
    if (located !== undefined) {
      const { scopeTaskId, entry } = located;
      const callId = entry.toolCallId ?? spawn.toolUseId;
      const turnKey = entry.sourceKey ?? entry.turnId;
      if (
        !spawnTool &&
        codexFollowUpTaskIds(fold, scopeTaskId, callId, turnKey).length > 0
      )
        return [];
      if (spawnTool) {
        const agent = agentPart(
          fold,
          { ...spawn, toolUseId: callId },
          scopeTaskId,
          depth,
          turnKey,
        );
        if (agent) return [agent];
      }
    }
  }
  return [
    coreToolCallToPart(
      {
        toolCallId: spawn.toolUseId,
        toolName: spawn.toolName,
        input: spawn.input,
      },
      spawn.result
        ? {
            toolCallId: spawn.toolUseId,
            output: spawn.result.output,
            isError: spawn.result.isError,
          }
        : undefined,
    ),
  ];
}

/**
 * The tool call behind a card's child row. The shared transform folds a
 * nested Claude Agent call into an `agent` block, which keeps no raw call, so
 * its call comes from the child activity entry it was built from.
 */
function subBlockCall(
  block: DisplayBlock,
  fold: AgentTaskFoldState,
  scopeTaskIds: readonly string[],
): SpawnCall | undefined {
  const settled =
    block.type === 'agent'
      ? (block.taskOutputResult ?? block.result)
      : 'result' in block
        ? block.result
        : undefined;
  const result = settled
    ? { result: { output: settled.output, isError: settled.isError } }
    : {};
  if (block.type === 'tool_use')
    return {
      toolUseId: block.toolUseId,
      toolName: block.toolName,
      input: block.input,
      ...result,
    };
  if (block.type !== 'agent') return undefined;
  const call = locateChildTool(fold, scopeTaskIds, block.toolUseId)?.entry.call;
  return {
    toolUseId: block.toolUseId,
    toolName: call?.toolName ?? 'Agent',
    input:
      call?.input ??
      JSON.stringify({
        subagent_type: block.subagentType,
        description: block.description,
        prompt: block.prompt,
        ...(block.runInBackground ? { run_in_background: true } : {}),
      }),
    ...result,
  };
}

/**
 * The child task and activity entry a card's child tool row came from. Rows
 * of a repeated call id carry their turn identity as a prefix.
 */
function locateChildTool(
  fold: AgentTaskFoldState,
  scopeTaskIds: readonly string[],
  toolUseId: string,
):
  | { readonly scopeTaskId: string; readonly entry: AgentTaskToolEntry }
  | undefined {
  for (const scopeTaskId of scopeTaskIds) {
    // A sibling's row carries its own task's namespace; a namespaced id
    // never resolves in another task.
    const prefix = namespacedToolId(scopeTaskId, '');
    const namespaced = toolUseId.startsWith(prefix);
    if (scopeTaskIds.length > 1 && !namespaced) continue;
    const id = namespaced ? toolUseId.slice(prefix.length) : toolUseId;
    const entry = fold.activity
      .get(scopeTaskId)
      ?.entries.find(
        (item): item is AgentTaskToolEntry =>
          item.kind === 'tool' &&
          (item.toolCallId === id ||
            `${item.sourceKey ?? item.turnId ?? item.messageId}\u0000${item.toolCallId}` ===
              id),
      );
    if (entry !== undefined) return { scopeTaskId, entry };
  }
  return undefined;
}
function agentUsage(
  task: AgentTaskCardRef | undefined,
  activity: AgentTaskActivity | undefined,
  hidden: (entry: AgentTaskToolEntry) => boolean = () => false,
): RemoteControlChatAgentBlockData['usage'] {
  const toolUses =
    activity?.entries.filter(
      (entry) =>
        entry.kind === 'tool' && entry.call !== undefined && !hidden(entry),
    ).length ?? 0;
  return agentTaskCardUsage(task, toolUses);
}

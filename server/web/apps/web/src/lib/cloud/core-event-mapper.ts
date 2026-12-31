import {
  EMPTY_AGENT_TASK_FOLD,
  applyAgentTaskUpsert,
  applyAgentTaskTurnIdentity,
  applyAgentTaskFrame,
  codexCollabReceiverTaskIds,
  codexTaskStamp,
  isAgentSpawnPart,
  isFoldedCodexFollowUp,
  projectAgentParts,
  rootSpawnToolCallId,
  rootSpawnTurnKey,
  type AgentTaskFoldState,
} from '@/lib/cloud/agent-task-fold';
import type {
  RemoteControlChatCompactionData,
  RemoteControlChatEventPayload,
  RemoteControlChatMessage,
  RemoteControlChatPart,
} from '@canopy/protocol/remote-control/shell';
import {
  coreToolCallToPart,
  reasoningPart,
  toolResultData,
} from '@/lib/cloud/cloud-tool-parts';
import { cloudDelegationPart } from '@/lib/cloud/cloud-delegation-parts';
import { agentTaskSpawnKey, cloudWireFrameTaskId } from '@/lib/cloud/core-wire';
import {
  BACKGROUND_WORK_SETTINGS_KEPT,
  BACKGROUND_WORK_SETTINGS_KEPT_NOTICE,
} from './background-work-wire';
import { isAgentTaskTerminalStatus } from '@canopy/protocol/cloud-session';
import type {
  CloudAgentTask,
  CloudCoreToolActivity,
  CloudCoreToolCall,
  CloudCoreToolResult,
  CloudHarnessWarning,
  CloudWireFrame,
} from '@/lib/cloud/core-wire';
import { coreArtifactToAttachmentPart } from './core-artifact-part';

export interface CloudStreamTarget {
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
  readonly chatId: string;
}

interface ActiveMessage {
  readonly messageId: string;
  readonly text: string;
  readonly parts: readonly RemoteControlChatPart[];
  readonly createdAtMs: number;
}

interface ToolPartLocation {
  readonly step: number;
  readonly index: number;
}

interface ActiveTurn {
  readonly turnId?: string;
  readonly sourceKey: string;
  readonly exactSourceKey?: string;
  readonly turn: number;
  readonly step: number;
  readonly messages: ActiveMessage[];
  readonly reasoning: string;
  readonly appliedEventIds: Set<string>;
  readonly toolCallParts: ReadonlyMap<string, ToolPartLocation>;
}

export interface MapperErrorMetadata {
  readonly errorCode?: string;
  readonly message?: string;
}

interface SettledSpawnMessage {
  readonly spawnToolCallId: string;
  readonly turn: ActiveTurn;
  readonly step: number;
  readonly status: RemoteControlChatMessage['status'];
  readonly error?: MapperErrorMetadata;
  readonly taskStatus?: CloudAgentTask['status'];
}

const FINISHED_SPAWN_MESSAGE_LIMIT = 64;
const SPAWN_MESSAGE_HARD_LIMIT = 128;

function isFinishedSpawnMessage(message: SettledSpawnMessage): boolean {
  return (
    message.taskStatus !== undefined &&
    message.taskStatus !== 'unknown' &&
    isAgentTaskTerminalStatus(message.taskStatus)
  );
}

function retainSpawnMessages(
  messages: readonly SettledSpawnMessage[],
  fold: AgentTaskFoldState,
): readonly SettledSpawnMessage[] {
  const classified = messages.map((message): SettledSpawnMessage => {
    const latestId = fold.spawnIndex.get(
      agentTaskSpawnKey(null, message.spawnToolCallId),
    );
    const latest =
      latestId === undefined ? undefined : fold.tasks.get(latestId);
    const fallback =
      latest?.spawnTurnId == null &&
      latestId !== undefined &&
      !fold.taskSourceKeys.has(latestId)
        ? latestId
        : undefined;
    const taskId =
      fold.spawnIndex.get(
        agentTaskSpawnKey(
          null,
          message.spawnToolCallId,
          message.turn.exactSourceKey,
        ),
      ) ??
      (message.turn.turnId === undefined
        ? undefined
        : fold.spawnIndex.get(
            agentTaskSpawnKey(
              null,
              message.spawnToolCallId,
              message.turn.turnId,
            ),
          )) ??
      fallback;
    const task = taskId === undefined ? undefined : fold.tasks.get(taskId);
    return task === undefined
      ? message
      : { ...message, taskStatus: task.status };
  });
  const finished = classified.filter(isFinishedSpawnMessage);
  const evicted = new Set(
    finished.slice(
      0,
      Math.max(0, finished.length - FINISHED_SPAWN_MESSAGE_LIMIT),
    ),
  );
  let excess = classified.length - evicted.size - SPAWN_MESSAGE_HARD_LIMIT;
  for (const message of classified) {
    if (excess <= 0) break;
    if (!evicted.has(message) && isFinishedSpawnMessage(message)) {
      evicted.add(message);
      excess--;
    }
  }
  for (const message of classified) {
    if (excess <= 0) break;
    if (message.taskStatus === undefined || message.taskStatus === 'unknown') {
      evicted.add(message);
      excess--;
    }
  }
  return classified.filter((message) => !evicted.has(message));
}

export interface MapperState {
  readonly agentTasks: AgentTaskFoldState;
  readonly canonicalTaskProjection: boolean;
  readonly settledSpawnMessages: readonly SettledSpawnMessage[];
  readonly active: ActiveTurn | null;
  readonly pendingError: MapperErrorMetadata | null;
  readonly finishedErrorTurn: ActiveTurn | null;
  readonly turn: number;
  readonly seenArtifacts: ReadonlySet<string>;
  readonly seenHarnessWarningIds: ReadonlySet<string>;
  readonly harnessWarningCount: number;
  readonly seenCompactionIds: ReadonlySet<string>;
  readonly compactionCount: number;
  readonly now: () => number;
}

export function createMapperState(now?: () => number): MapperState {
  return {
    agentTasks: EMPTY_AGENT_TASK_FOLD,
    canonicalTaskProjection: false,
    settledSpawnMessages: [],
    active: null,
    pendingError: null,
    finishedErrorTurn: null,
    turn: 0,
    seenArtifacts: new Set(),
    seenHarnessWarningIds: new Set(),
    harnessWarningCount: 0,
    seenCompactionIds: new Set(),
    compactionCount: 0,
    now: now ?? ((): number => Date.now()),
  };
}

const DEFAULT_TOOL_SOURCE_KEY = 'assistant';

export interface MapCoreFrameResult {
  readonly state: MapperState;
  readonly events: readonly RemoteControlChatEventPayload[];
  readonly terminalDisposition?: 'accepted' | 'stale';
  readonly streamingStatus?: 'compacting' | null;
}

function toMessage(
  target: CloudStreamTarget,
  agentTasks: AgentTaskFoldState,
  active: ActiveMessage,
  reasoning: string,
  status: RemoteControlChatMessage['status'],
  now: number,
  sourceKey?: string,
  error?: MapperErrorMetadata,
  turnKey?: string,
): RemoteControlChatMessage {
  const message: RemoteControlChatMessage = {
    messageId: active.messageId,
    ...(sourceKey === undefined ? {} : { sourceKey }),
    chatId: target.chatId,
    role: 'assistant',
    status,
    text: active.text || (status === 'failed' ? (error?.message ?? '') : ''),
    createdAtMs: active.createdAtMs,
    updatedAtMs: now,
  };
  if (error?.errorCode !== undefined) {
    message.errorCode = error.errorCode;
  }
  if (error?.message !== undefined) {
    message.errorMessage = error.message;
  }
  const parts = composeParts(
    reasoning,
    projectAgentParts(active.parts, agentTasks, turnKey ?? sourceKey),
  );
  if (parts.length > 0) {
    message.parts = parts;
  }
  return message;
}

const composedParts = new WeakMap<
  readonly RemoteControlChatPart[],
  { reasoning: string; parts: RemoteControlChatPart[] }
>();

export function composeParts(
  reasoning: string,
  parts: readonly RemoteControlChatPart[],
): RemoteControlChatPart[] {
  const cached = composedParts.get(parts);
  if (cached?.reasoning === reasoning) return cached.parts;
  const result =
    reasoning.length > 0 ? [reasoningPart(reasoning), ...parts] : parts.slice();
  composedParts.set(parts, { reasoning, parts: result });
  return result;
}

function newMessage(
  target: CloudStreamTarget,
  sourceKey: string,
  turn: number,
  step: number,
  now: number,
): ActiveMessage {
  return {
    messageId: `cloud:${target.chatId}:${sourceKey}:${turn}:${step}`,
    text: '',
    parts: [],
    createdAtMs: now,
  };
}

function synthesizeActive(
  state: MapperState,
  target: CloudStreamTarget,
  sourceKey: string,
  now: number,
  exactSourceKey?: string,
): ActiveTurn {
  const turn = state.turn + 1;
  return {
    sourceKey,
    ...(exactSourceKey === undefined ? {} : { exactSourceKey }),
    turn,
    step: 0,
    messages: [newMessage(target, sourceKey, turn, 0, now)],
    reasoning: '',
    appliedEventIds: new Set(),
    toolCallParts: new Map(),
  };
}

function rememberEventId(ids: Set<string>, id: string): Set<string> {
  ids.add(id);
  if (ids.size > 256) {
    const oldest = ids.values().next().value;
    if (oldest !== undefined) ids.delete(oldest);
  }
  return ids;
}

function activeMessage(turn: ActiveTurn): ActiveMessage {
  return messageAt(turn, turn.step);
}

function messageAt(turn: ActiveTurn, step: number): ActiveMessage {
  const message = turn.messages[step];
  if (message === undefined) {
    throw new Error(`Missing cloud turn sub-message at step ${step}`);
  }
  return message;
}

function updateMessage(
  turn: ActiveTurn,
  step: number,
  message: ActiveMessage,
): ActiveTurn {
  turn.messages[step] = message;
  return turn;
}

function messageEvent(
  target: CloudStreamTarget,
  agentTasks: AgentTaskFoldState,
  turn: ActiveTurn,
  step: number,
  status: RemoteControlChatMessage['status'],
  now: number,
  error?: MapperErrorMetadata,
): RemoteControlChatEventPayload {
  return emit(
    target,
    toMessage(
      target,
      agentTasks,
      messageAt(turn, step),
      step === 0 ? turn.reasoning : '',
      status,
      now,
      turn.exactSourceKey,
      error,
      turn.turnId,
    ),
  );
}

function openNextMessage(
  turn: ActiveTurn,
  target: CloudStreamTarget,
  now: number,
): ActiveTurn {
  const step = turn.step + 1;
  return {
    ...turn,
    step,
    messages: [
      ...turn.messages,
      newMessage(target, turn.sourceKey, turn.turn, step, now),
    ],
  };
}

function hasToolParts(message: ActiveMessage): boolean {
  return message.parts.some(
    (part) => part.kind === 'tool_use' || part.kind === 'tool_result',
  );
}

function emit(
  target: CloudStreamTarget,
  message: RemoteControlChatMessage,
): RemoteControlChatEventPayload {
  return {
    scope: 'worktree',
    workspaceLocalId: target.workspaceLocalId,
    worktreeLocalId: target.worktreeLocalId,
    chatId: target.chatId,
    message,
  };
}

const HARNESS_WARNING_COPY: Readonly<Partial<Record<string, string>>> = {
  [BACKGROUND_WORK_SETTINGS_KEPT]: BACKGROUND_WORK_SETTINGS_KEPT_NOTICE,
};

function harnessWarningText(
  frame: Extract<CloudWireFrame, { type: 'harness.warning' }>,
): string {
  const headline =
    frame.warningMessage ??
    HARNESS_WARNING_COPY[frame.warningCode] ??
    `The agent reported a warning (${frame.warningCode.replaceAll('_', ' ').trim()}).`;
  const details = harnessWarningDetails(frame);
  if (details.length === 0) return headline;
  return `${headline}\n\n${details.map((detail) => `- ${escapeWarningDetail(detail)}`).join('\n')}`;
}

function escapeWarningDetail(value: string): string {
  return value.replace(
    /[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/g,
    (character) => `&#${character.charCodeAt(0)};`,
  );
}

function harnessWarningDetails(warning: CloudHarnessWarning): string[] {
  return [
    ...new Set(
      [...(warning.warnings ?? []), ...(warning.filenames ?? [])]
        .map((detail) => detail.replace(/[\r\n]+/g, ' ').trim())
        .filter((detail) => detail.length > 0),
    ),
  ];
}

export function coreToolResultToPart(
  result: CloudCoreToolResult,
): RemoteControlChatPart {
  return { kind: 'tool_result', data: toolResultData(result) };
}

function withFoldedResult(
  part: RemoteControlChatPart,
  result: CloudCoreToolResult,
): RemoteControlChatPart {
  const data = partData(part);
  const { toolName, input, toolUseId } = data;
  if (
    part.kind === 'tool_use' &&
    typeof toolName === 'string' &&
    typeof input === 'string'
  ) {
    const delegation = cloudDelegationPart({
      ...(typeof toolUseId === 'string' && toolUseId !== ''
        ? { toolCallId: toolUseId }
        : {}),
      toolName,
      input,
      result,
    });
    if (delegation !== undefined) return delegation;
  }
  return { ...part, data: { ...data, result: toolResultData(result) } };
}

export interface ToolPartFold {
  readonly parts: readonly RemoteControlChatPart[];
  readonly callIndexById: ReadonlyMap<string, number>;
}

export function foldToolActivity(
  fold: ToolPartFold,
  activity: CloudCoreToolActivity,
): ToolPartFold | null {
  return activity.kind === 'call'
    ? foldToolCall(fold, activity.call)
    : foldToolResult(fold, activity.result);
}

export const EMPTY_TOOL_PART_FOLD: ToolPartFold = {
  parts: [],
  callIndexById: new Map(),
};

export function foldToolActivityHistory(
  activity: readonly CloudCoreToolActivity[],
): RemoteControlChatPart[] {
  let fold = EMPTY_TOOL_PART_FOLD;
  for (const entry of activity) {
    fold = foldToolActivity(fold, entry) ?? fold;
  }
  return [...fold.parts];
}

function foldToolCall(
  fold: ToolPartFold,
  call: CloudCoreToolCall,
): ToolPartFold | null {
  const id = call.toolCallId;
  if (id !== undefined && fold.callIndexById.has(id)) return null;
  const orphanIndex =
    id === undefined ? -1 : indexOfOrphanResult(fold.parts, id);
  const orphan = orphanIndex >= 0 ? fold.parts[orphanIndex] : undefined;
  const parts = [...fold.parts];
  if (orphanIndex >= 0) parts.splice(orphanIndex, 1);
  parts.push(coreToolCallToPart(call, orphanResultOf(orphan)));
  const callIndexById = new Map(fold.callIndexById);
  if (id !== undefined) {
    if (orphanIndex >= 0) {
      for (const [key, index] of callIndexById) {
        if (index > orphanIndex) callIndexById.set(key, index - 1);
      }
    }
    callIndexById.set(id, parts.length - 1);
  }
  return { parts, callIndexById };
}

function foldToolResult(
  fold: ToolPartFold,
  result: CloudCoreToolResult,
): ToolPartFold | null {
  const id = result.toolCallId;
  const index = id === undefined ? undefined : fold.callIndexById.get(id);
  if (index !== undefined) {
    const existing = fold.parts[index];
    if (isSameFoldedResult(existing, result)) return null;
    const parts = [...fold.parts];
    parts[index] = withFoldedResult(existing, result);
    return { ...fold, parts };
  }
  if (id !== undefined && indexOfOrphanResult(fold.parts, id) >= 0) {
    return null;
  }
  return { ...fold, parts: [...fold.parts, coreToolResultToPart(result)] };
}

function applyToolFrame(
  turn: ActiveTurn,
  activity: CloudCoreToolActivity,
  toolCallId: string | undefined,
  eventId: string | undefined,
): ActiveTurn | null {
  const replayKey = toolCallId === undefined ? eventId : undefined;
  if (replayKey !== undefined && turn.appliedEventIds.has(replayKey)) {
    return null;
  }
  const folded = applyToolActivity(turn, activity);
  if (!folded || replayKey === undefined) return folded;
  return {
    ...folded,
    appliedEventIds: rememberEventId(folded.appliedEventIds, replayKey),
  };
}

function applyToolActivity(
  turn: ActiveTurn,
  activity: CloudCoreToolActivity,
): ActiveTurn | null {
  if (activity.kind === 'result' && activity.result.toolCallId !== undefined) {
    const location = turn.toolCallParts.get(activity.result.toolCallId);
    if (location !== undefined) {
      const message = messageAt(turn, location.step);
      const existing = message.parts[location.index];
      if (existing === undefined) return null;
      if (isSameFoldedResult(existing, activity.result)) return null;
      const parts = [...message.parts];
      parts[location.index] = withFoldedResult(existing, activity.result);
      return updateMessage(turn, location.step, { ...message, parts });
    }
    if (findOrphanResult(turn, activity.result.toolCallId) !== undefined) {
      return null;
    }
  }
  if (activity.kind === 'call' && activity.call.toolCallId !== undefined) {
    const orphan = findOrphanResult(turn, activity.call.toolCallId);
    if (orphan !== undefined) {
      return applyToolActivityAtStep(turn, orphan.step, activity);
    }
  }
  return applyToolActivityAtStep(turn, turn.step, activity);
}

function applyToolActivityAtStep(
  turn: ActiveTurn,
  step: number,
  activity: CloudCoreToolActivity,
): ActiveTurn | null {
  const message = messageAt(turn, step);
  const callIndexById = new Map<string, number>();
  for (const [id, location] of turn.toolCallParts) {
    if (location.step === step) callIndexById.set(id, location.index);
  }
  const folded = foldToolActivity(
    { parts: message.parts, callIndexById },
    activity,
  );
  if (!folded) return null;
  const toolCallParts = new Map(turn.toolCallParts);
  for (const [id, location] of toolCallParts) {
    if (location.step === step) toolCallParts.delete(id);
  }
  for (const [id, index] of folded.callIndexById) {
    toolCallParts.set(id, { step, index });
  }
  return {
    ...updateMessage(turn, step, { ...message, parts: folded.parts }),
    toolCallParts,
  };
}

function findOrphanResult(
  turn: ActiveTurn,
  toolCallId: string,
): ToolPartLocation | undefined {
  for (let step = 0; step < turn.messages.length; step += 1) {
    const message = messageAt(turn, step);
    const index = indexOfOrphanResult(message.parts, toolCallId);
    if (index >= 0) return { step, index };
  }
  return undefined;
}

function reconcileFinalText(turn: ActiveTurn, finalText: string): ActiveTurn {
  const priorTextSteps: Array<{ step: number; text: string }> = [];
  for (let step = 0; step < turn.step; step += 1) {
    const text = messageAt(turn, step).text;
    if (text.length > 0) priorTextSteps.push({ step, text });
  }

  const current = activeMessage(turn);
  if (priorTextSteps.length === 0) {
    return updateMessage(turn, turn.step, { ...current, text: finalText });
  }

  const separatedPrefix = priorTextSteps.map(({ text }) => text).join('\n\n');
  const compactPrefix = priorTextSteps.map(({ text }) => text).join('');
  let tail: string | undefined;
  if (finalText === separatedPrefix || finalText === compactPrefix) {
    tail = '';
  } else if (finalText.startsWith(`${separatedPrefix}\n\n`)) {
    tail = finalText.slice(separatedPrefix.length + 2);
  } else if (finalText.startsWith(compactPrefix)) {
    tail = finalText.slice(compactPrefix.length);
  }

  if (tail !== undefined) {
    return updateMessage(turn, turn.step, { ...current, text: tail });
  }

  return updateMessage(turn, turn.step, {
    ...current,
    text: finalText,
  });
}

function partData(part: RemoteControlChatPart): Record<string, unknown> {
  return part.data !== null && typeof part.data === 'object'
    ? { ...part.data }
    : {};
}

function indexOfOrphanResult(
  parts: readonly RemoteControlChatPart[],
  toolCallId: string,
): number {
  return parts.findIndex(
    (part) =>
      part.kind === 'tool_result' && partData(part).toolUseId === toolCallId,
  );
}

function orphanResultOf(
  part: RemoteControlChatPart | undefined,
): CloudCoreToolResult | undefined {
  if (!part) return undefined;
  const data = partData(part);
  return {
    toolCallId: typeof data.toolUseId === 'string' ? data.toolUseId : undefined,
    output: typeof data.output === 'string' ? data.output : '',
    isError: data.isError === true,
  };
}

function isSameFoldedResult(
  part: RemoteControlChatPart,
  result: CloudCoreToolResult,
): boolean {
  if (part.kind === 'agent' && 'delegation' in partData(part)) return true;
  const existing = partData(part).result;
  if (existing === null || typeof existing !== 'object') return false;
  const record: Record<string, unknown> = { ...existing };
  return record.output === result.output && record.isError === result.isError;
}

function reemitTaskOwner(
  state: MapperState,
  target: CloudStreamTarget,
  taskId: string,
  now: number,
): RemoteControlChatEventPayload[] {
  const spawnId = rootSpawnToolCallId(state.agentTasks, taskId);
  if (spawnId === undefined) return [];
  const turnKey = rootSpawnTurnKey(state.agentTasks, taskId);
  const ownsTask = (turn: ActiveTurn): boolean =>
    turnKey === undefined ||
    turnKey === turn.exactSourceKey ||
    turnKey === turn.turnId;
  const location =
    state.active && ownsTask(state.active)
      ? state.active.toolCallParts.get(spawnId)
      : undefined;
  if (state.active && location)
    return [
      messageEvent(
        target,
        state.agentTasks,
        state.active,
        location.step,
        location.step === state.active.step ? 'streaming' : 'complete',
        now,
      ),
    ];
  const entry = [...state.settledSpawnMessages]
    .reverse()
    .find(
      (message) =>
        message.spawnToolCallId === spawnId && ownsTask(message.turn),
    );
  return entry === undefined
    ? []
    : [
        messageEvent(
          target,
          state.agentTasks,
          entry.turn,
          entry.step,
          entry.status,
          now,
          entry.error,
        ),
      ];
}

function reemitTaskOwners(
  state: MapperState,
  target: CloudStreamTarget,
  now: number,
  taskIds: readonly string[],
): RemoteControlChatEventPayload[] {
  const events = new Map<string, RemoteControlChatEventPayload>();
  for (const taskId of new Set(taskIds))
    for (const event of reemitTaskOwner(state, target, taskId, now))
      events.set(event.message.messageId, event);
  return [...events.values()];
}

export function projectMapperAgentTasks(
  state: MapperState,
  target: CloudStreamTarget,
  agentTasks: AgentTaskFoldState,
): MapCoreFrameResult {
  if (state.agentTasks === agentTasks && state.canonicalTaskProjection)
    return { state, events: [] };
  const next: MapperState = {
    ...state,
    agentTasks,
    canonicalTaskProjection: true,
    settledSpawnMessages: [],
  };
  const events = new Map<string, RemoteControlChatEventPayload>();
  for (const taskId of agentTasks.order) {
    if (
      state.agentTasks.tasks.get(taskId) === agentTasks.tasks.get(taskId) &&
      state.agentTasks.activity.get(taskId) ===
        agentTasks.activity.get(taskId) &&
      state.agentTasks.taskSourceKeys.get(taskId) ===
        agentTasks.taskSourceKeys.get(taskId) &&
      codexTaskStamp(state.agentTasks, taskId) ===
        codexTaskStamp(agentTasks, taskId)
    )
      continue;
    for (const event of reemitTaskOwner(next, target, taskId, state.now()))
      events.set(event.message.messageId, event);
  }
  return {
    state: {
      ...next,
      settledSpawnMessages: retainSpawnMessages(
        next.settledSpawnMessages,
        agentTasks,
      ),
    },
    events: [...events.values()],
  };
}

export function mapCoreFrame(
  state: MapperState,
  target: CloudStreamTarget,
  frame: CloudWireFrame,
  eventId?: string,
): MapCoreFrameResult {
  const now = state.now();
  if (
    frame.type === 'message.start' &&
    cloudWireFrameTaskId(frame) === undefined
  ) {
    const agentTasks = applyAgentTaskTurnIdentity(
      state.agentTasks,
      frame.turnId,
      frame.sourceKey,
    );
    if (agentTasks !== state.agentTasks) state = { ...state, agentTasks };
  }

  const frameTaskId = cloudWireFrameTaskId(frame);
  if (frameTaskId !== undefined) {
    const agentTasks = applyAgentTaskFrame(
      state.agentTasks,
      frameTaskId,
      frame,
      eventId,
    );
    if (agentTasks === null) return { state, events: [] };
    const next: MapperState = { ...state, agentTasks };
    return {
      state: next,
      events: reemitTaskOwners(next, target, now, [
        frameTaskId,
        ...codexCollabReceiverTaskIds(
          agentTasks,
          frame,
          undefined,
          frameTaskId,
        ),
      ]),
    };
  }

  if (frame.type === 'tool.call' || frame.type === 'tool.result') {
    const turnKey = state.active?.turnId ?? state.active?.exactSourceKey;
    const agentTasks = applyAgentTaskFrame(
      state.agentTasks,
      null,
      frame,
      eventId,
      turnKey,
    );
    if (agentTasks !== null) state = { ...state, agentTasks };
    if (isFoldedCodexFollowUp(state.agentTasks, frame, turnKey))
      return {
        state,
        events:
          agentTasks === null
            ? []
            : reemitTaskOwners(
                state,
                target,
                now,
                codexCollabReceiverTaskIds(state.agentTasks, frame, turnKey),
              ),
      };
  }

  switch (frame.type) {
    case 'task.upsert': {
      const agentTasks = applyAgentTaskUpsert(
        state.agentTasks,
        frame.task,
        frame.sourceKey,
      );
      if (agentTasks === null) return { state, events: [] };
      const next: MapperState = { ...state, agentTasks };
      return {
        state: {
          ...next,
          settledSpawnMessages: retainSpawnMessages(
            next.settledSpawnMessages,
            agentTasks,
          ),
        },
        events: reemitTaskOwner(next, target, frame.task.taskId, now),
      };
    }
    case 'message.start': {
      if (frame.role !== 'assistant') return { state, events: [] };
      const sourceKey = frame.sourceKey ?? DEFAULT_TOOL_SOURCE_KEY;
      const turn = state.turn + 1;
      const active: ActiveTurn = {
        ...(frame.turnId === undefined ? {} : { turnId: frame.turnId }),
        sourceKey,
        ...(frame.sourceKey === undefined
          ? {}
          : { exactSourceKey: frame.sourceKey }),
        turn,
        step: 0,
        messages: [newMessage(target, sourceKey, turn, 0, now)],
        reasoning: '',
        appliedEventIds: new Set(),
        toolCallParts: new Map(),
      };
      const next: MapperState = {
        ...state,
        active,
        pendingError: null,
        finishedErrorTurn: null,
        turn,
      };
      return {
        state: next,
        events: [
          messageEvent(target, state.agentTasks, active, 0, 'streaming', now),
        ],
      };
    }

    case 'message.delta': {
      if (frame.textDelta.length === 0) return { state, events: [] };
      let base =
        state.active ??
        synthesizeActive(
          state,
          target,
          frame.sourceKey ?? DEFAULT_TOOL_SOURCE_KEY,
          now,
          frame.sourceKey,
        );
      if (
        frame.sourceKey !== undefined &&
        base.exactSourceKey !== undefined &&
        base.exactSourceKey !== frame.sourceKey
      ) {
        return { state, events: [] };
      }
      if (frame.sourceKey !== undefined && base.exactSourceKey === undefined) {
        base = { ...base, exactSourceKey: frame.sourceKey };
      }
      const turn = state.active ? state.turn : state.turn + 1;
      if (eventId !== undefined && base.appliedEventIds.has(eventId)) {
        return { state: { ...state, active: base, turn }, events: [] };
      }
      const prior = activeMessage(base);
      const events: RemoteControlChatEventPayload[] = [];
      if (hasToolParts(prior)) {
        events.push(
          messageEvent(
            target,
            state.agentTasks,
            base,
            base.step,
            'complete',
            now,
          ),
        );
        base = openNextMessage(base, target, now);
      }
      const appliedEventIds =
        eventId === undefined
          ? base.appliedEventIds
          : rememberEventId(base.appliedEventIds, eventId);
      const active = activeMessage(base);
      const nextActive = updateMessage(base, base.step, {
        ...active,
        text: active.text + frame.textDelta,
      });
      const activeWithEventIds = { ...nextActive, appliedEventIds };
      const next: MapperState = {
        ...state,
        active: activeWithEventIds,
        turn,
      };
      return {
        state: next,
        events: [
          ...events,
          messageEvent(
            target,
            state.agentTasks,
            activeWithEventIds,
            activeWithEventIds.step,
            'streaming',
            now,
          ),
        ],
      };
    }

    case 'message.reasoning': {
      if (frame.reasoningDelta.length === 0) return { state, events: [] };
      let base =
        state.active ??
        synthesizeActive(
          state,
          target,
          frame.sourceKey ?? DEFAULT_TOOL_SOURCE_KEY,
          now,
          frame.sourceKey,
        );
      if (
        frame.sourceKey !== undefined &&
        base.exactSourceKey !== undefined &&
        base.exactSourceKey !== frame.sourceKey
      ) {
        return { state, events: [] };
      }
      if (frame.sourceKey !== undefined && base.exactSourceKey === undefined) {
        base = { ...base, exactSourceKey: frame.sourceKey };
      }
      const turn = state.active ? state.turn : state.turn + 1;
      if (eventId !== undefined && base.appliedEventIds.has(eventId)) {
        return { state: { ...state, active: base, turn }, events: [] };
      }
      const appliedEventIds =
        eventId === undefined
          ? base.appliedEventIds
          : rememberEventId(base.appliedEventIds, eventId);
      const active: ActiveTurn = {
        ...base,
        reasoning: base.reasoning + frame.reasoningDelta,
        appliedEventIds,
      };
      const next: MapperState = { ...state, active, turn };
      return {
        state: next,
        events: [
          messageEvent(
            target,
            state.agentTasks,
            active,
            0,
            active.step === 0 ? 'streaming' : 'complete',
            now,
          ),
        ],
      };
    }

    case 'tool.call': {
      let base =
        state.active ??
        synthesizeActive(state, target, DEFAULT_TOOL_SOURCE_KEY, now);
      const turn = state.active ? state.turn : state.turn + 1;
      const replayKey =
        frame.call.toolCallId === undefined ? eventId : undefined;
      if (
        (frame.call.toolCallId !== undefined &&
          base.toolCallParts.has(frame.call.toolCallId)) ||
        (replayKey !== undefined && base.appliedEventIds.has(replayKey))
      ) {
        return { state: { ...state, active: base, turn }, events: [] };
      }
      const events: RemoteControlChatEventPayload[] = [];
      const orphanLocation =
        frame.call.toolCallId === undefined
          ? undefined
          : findOrphanResult(base, frame.call.toolCallId);
      if (orphanLocation === undefined && activeMessage(base).text.length > 0) {
        events.push(
          messageEvent(
            target,
            state.agentTasks,
            base,
            base.step,
            'complete',
            now,
          ),
        );
        base = openNextMessage(base, target, now);
      }
      const active = applyToolFrame(
        base,
        { kind: 'call', call: frame.call },
        frame.call.toolCallId,
        eventId,
      );
      const next: MapperState = { ...state, active: active ?? base, turn };
      if (!active) return { state: next, events: [] };
      const location = orphanLocation?.step ?? active.step;
      return {
        state: next,
        events: [
          ...events,
          messageEvent(
            target,
            state.agentTasks,
            active,
            location,
            location === active.step ? 'streaming' : 'complete',
            now,
          ),
        ],
      };
    }

    case 'tool.result': {
      let base =
        state.active ??
        synthesizeActive(state, target, DEFAULT_TOOL_SOURCE_KEY, now);
      const turn = state.active ? state.turn : state.turn + 1;
      const toolCallId = frame.result.toolCallId;
      const replayKey = toolCallId === undefined ? eventId : undefined;
      if (
        (toolCallId !== undefined &&
          findOrphanResult(base, toolCallId) !== undefined) ||
        (replayKey !== undefined && base.appliedEventIds.has(replayKey))
      ) {
        return { state: { ...state, active: base, turn }, events: [] };
      }
      const events: RemoteControlChatEventPayload[] = [];
      const knownCall =
        toolCallId === undefined
          ? undefined
          : base.toolCallParts.get(toolCallId);
      if (knownCall === undefined && activeMessage(base).text.length > 0) {
        events.push(
          messageEvent(
            target,
            state.agentTasks,
            base,
            base.step,
            'complete',
            now,
          ),
        );
        base = openNextMessage(base, target, now);
      }
      const active = applyToolFrame(
        base,
        { kind: 'result', result: frame.result },
        frame.result.toolCallId,
        eventId,
      );
      const next: MapperState = { ...state, active: active ?? base, turn };
      if (!active) return { state: next, events: [] };
      const location =
        frame.result.toolCallId === undefined
          ? active.step
          : (active.toolCallParts.get(frame.result.toolCallId)?.step ??
            active.step);
      return {
        state: next,
        events: [
          ...events,
          messageEvent(
            target,
            state.agentTasks,
            active,
            location,
            location === active.step ? 'streaming' : 'complete',
            now,
          ),
        ],
      };
    }

    case 'artifact.created': {
      if (!state.active) return { state, events: [] };
      const { toolCallId, artifactIndex } = frame.artifact;
      const key = `${toolCallId}:${artifactIndex}`;
      if (state.seenArtifacts.has(key)) return { state, events: [] };
      const seenArtifacts = new Set(state.seenArtifacts);
      seenArtifacts.add(key);
      const current = activeMessage(state.active);
      const active = updateMessage(state.active, state.active.step, {
        ...current,
        parts: [...current.parts, coreArtifactToAttachmentPart(frame.artifact)],
      });
      const next: MapperState = { ...state, active, seenArtifacts };
      return {
        state: next,
        events: [
          messageEvent(
            target,
            state.agentTasks,
            active,
            active.step,
            'streaming',
            now,
          ),
        ],
      };
    }

    case 'message.finish': {
      if (
        state.active !== null &&
        state.active.exactSourceKey !== undefined &&
        frame.sourceKey !== undefined &&
        frame.sourceKey !== state.active.exactSourceKey
      ) {
        return { state, events: [], terminalDisposition: 'stale' };
      }
      let base =
        state.active ??
        synthesizeActive(
          state,
          target,
          frame.sourceKey ?? 'assistant',
          now,
          frame.sourceKey,
        );
      if (base.exactSourceKey === undefined && frame.sourceKey !== undefined) {
        base = { ...base, exactSourceKey: frame.sourceKey };
      }
      const turn = state.active ? state.turn : state.turn + 1;
      const isCancelledFinish =
        frame.finishReason === 'interrupted' ||
        frame.finishReason === 'cancelled';
      const shouldApplyFinalText =
        frame.finalText !== undefined &&
        (!isCancelledFinish || activeMessage(base).text.length === 0);
      const events: RemoteControlChatEventPayload[] = [];
      let sealedToolStep: number | undefined;
      if (shouldApplyFinalText && hasToolParts(activeMessage(base))) {
        sealedToolStep = base.step;
        base = openNextMessage(base, target, now);
      }
      let active = base;
      if (shouldApplyFinalText) {
        active = reconcileFinalText(base, frame.finalText);
      }
      if (
        frame.reasoningText !== undefined &&
        (!isCancelledFinish || active.reasoning.length === 0)
      ) {
        active = { ...active, reasoning: frame.reasoningText };
        if (active.step > 0) {
          events.push(
            messageEvent(target, state.agentTasks, active, 0, 'complete', now),
          );
        }
      }
      const status: RemoteControlChatMessage['status'] = isCancelledFinish
        ? 'cancelled'
        : frame.finishReason === 'error' || state.pendingError
          ? 'failed'
          : 'complete';
      const terminal = activeMessage(active);
      const hasTerminalContent =
        terminal.text.length > 0 || terminal.parts.length > 0;
      const settledSpawnMessages = [...state.settledSpawnMessages];
      for (const [spawnToolCallId, location] of active.toolCallParts) {
        const part = messageAt(active, location.step).parts[location.index];
        if (part === undefined || !isAgentSpawnPart(part)) continue;
        const isTerminal =
          location.step === active.step ||
          (location.step === sealedToolStep && !hasTerminalContent);
        settledSpawnMessages.push({
          spawnToolCallId,
          turn: active,
          step: location.step,
          status: isTerminal ? status : 'complete',
          ...(isTerminal && state.pendingError
            ? { error: state.pendingError }
            : {}),
        });
      }
      const next: MapperState = {
        ...state,
        active: null,
        pendingError: null,
        finishedErrorTurn: status === 'failed' ? active : null,
        turn,
        settledSpawnMessages: state.canonicalTaskProjection
          ? []
          : retainSpawnMessages(settledSpawnMessages, state.agentTasks),
      };
      const terminalEvents: RemoteControlChatEventPayload[] = [];
      if (sealedToolStep !== undefined) {
        terminalEvents.push(
          messageEvent(
            target,
            state.agentTasks,
            active,
            sealedToolStep,
            hasTerminalContent ? 'complete' : status,
            now,
            hasTerminalContent ? undefined : (state.pendingError ?? undefined),
          ),
        );
      }
      if (hasTerminalContent || sealedToolStep === undefined) {
        terminalEvents.push(
          messageEvent(
            target,
            state.agentTasks,
            active,
            active.step,
            status,
            now,
            state.pendingError ?? undefined,
          ),
        );
      }
      return {
        state: next,
        events: [...events, ...terminalEvents],
        terminalDisposition: 'accepted',
      };
    }

    case 'unparseable': {
      if (!state.active) return { state, events: [] };
      const failed = messageEvent(
        target,
        state.agentTasks,
        state.active,
        state.active.step,
        'failed',
        now,
      );
      const next: MapperState = {
        ...state,
        active: null,
        pendingError: null,
      };
      return { state: next, events: [failed] };
    }

    case 'error': {
      const pendingError: MapperErrorMetadata = {
        ...(frame.errorCode === undefined
          ? {}
          : { errorCode: frame.errorCode }),
        ...(frame.message === undefined ? {} : { message: frame.message }),
      };
      if (state.active === null && state.finishedErrorTurn !== null) {
        const turn = state.finishedErrorTurn;
        return {
          state,
          events: [
            messageEvent(
              target,
              state.agentTasks,
              turn,
              turn.step,
              'failed',
              now,
              pendingError,
            ),
          ],
        };
      }
      return {
        state: { ...state, pendingError },
        events: [],
      };
    }

    case 'harness.warning': {
      if (eventId !== undefined && state.seenHarnessWarningIds.has(eventId)) {
        return { state, events: [] };
      }
      const harnessWarningCount = state.harnessWarningCount + 1;
      const warningId = eventId ?? `live-${harnessWarningCount}`;
      const seenHarnessWarningIds = new Set(state.seenHarnessWarningIds);
      if (eventId !== undefined) seenHarnessWarningIds.add(eventId);
      const next: MapperState = {
        ...state,
        seenHarnessWarningIds,
        harnessWarningCount,
      };
      const warningMessagePrefix = target.chatId.startsWith('cloud:')
        ? target.chatId
        : `cloud:${target.chatId}`;
      return {
        state: next,
        events: [
          emit(target, {
            messageId: `${warningMessagePrefix}:harness-warning:${warningId}`,
            chatId: target.chatId,
            role: 'system',
            status: 'complete',
            text: harnessWarningText(frame),
            createdAtMs: now,
            updatedAtMs: now,
          }),
        ],
      };
    }

    case 'harness.event': {
      if (frame.kind === 'status') {
        return { state, events: [], streamingStatus: frame.status };
      }
      if (eventId !== undefined && state.seenCompactionIds.has(eventId)) {
        return { state, events: [] };
      }
      const compactionCount = state.compactionCount + 1;
      const compactionId = eventId ?? `live-${compactionCount}`;
      const seenCompactionIds = new Set(state.seenCompactionIds);
      if (eventId !== undefined) seenCompactionIds.add(eventId);
      const next: MapperState = {
        ...state,
        seenCompactionIds,
        compactionCount,
      };
      const messagePrefix = target.chatId.startsWith('cloud:')
        ? target.chatId
        : `cloud:${target.chatId}`;
      const data: RemoteControlChatCompactionData = {
        occurredAt: now,
        ...(frame.trigger === undefined ? {} : { trigger: frame.trigger }),
        ...(frame.summary === undefined ? {} : { summary: frame.summary }),
        ...(frame.tokensBefore === undefined
          ? {}
          : { tokensBefore: frame.tokensBefore }),
        ...(frame.tokensAfter === undefined
          ? {}
          : { tokensAfter: frame.tokensAfter }),
      };
      return {
        state: next,
        events: [
          emit(target, {
            messageId: `${messagePrefix}:compaction:${compactionId}`,
            chatId: target.chatId,
            role: 'system',
            status: 'complete',
            text: '',
            parts: [{ kind: 'compaction', data }],
            createdAtMs: now,
            updatedAtMs: now,
          }),
        ],
      };
    }

    case 'ignored':
      return { state, events: [] };
    case 'task.error':
      return { state, events: [] };
  }
}

export function seedProvisionalTools(
  state: MapperState,
  target: CloudStreamTarget,
  turn: { readonly turnId: string; readonly sourceKey: string },
  activity: readonly CloudCoreToolActivity[],
): MapCoreFrameResult {
  if (state.active !== null || activity.length === 0)
    return { state, events: [] };
  let next = mapCoreFrame(state, target, {
    type: 'message.start',
    role: 'assistant',
    turnId: turn.turnId,
    sourceKey: turn.sourceKey,
  }).state;
  const events: RemoteControlChatEventPayload[] = [];
  for (const entry of activity) {
    const mapped = mapCoreFrame(
      next,
      target,
      entry.kind === 'call'
        ? { type: 'tool.call', call: entry.call }
        : { type: 'tool.result', result: entry.result },
    );
    next = mapped.state;
    events.push(...mapped.events);
  }
  return { state: next, events };
}

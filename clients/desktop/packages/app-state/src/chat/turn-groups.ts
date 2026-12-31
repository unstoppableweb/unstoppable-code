import { isPlanFileWrite } from '@canopy/protocol/plan-tool-input';
import { isRemoteControlChatOriginMarkerKind } from '@canopy/protocol/remote-control/shell';
import { isClaudeAiCreditsFallbackErrorCode } from '@canopy/protocol/llm-gateway';
import { isCodexAccountModelAccessFailure } from '@canopy/protocol/auth-recovery';
import {
  readAntigravityVerification,
  readSessionResumeFailure,
} from '@canopy/protocol/session-recovery';
import type {
  RemoteControlChatMessage,
  RemoteControlChatPart,
  RemoteControlChatToolFamily,
  RemoteControlChatTurnGroup,
  TurnOutcomeCounts,
  TurnOutcomeStepDetail,
  TurnOutcomeEvidence,
  ToolInterruption,
} from '@canopy/protocol/remote-control/shell';
import {
  classifyTurnStepOutcome,
  countRecoveredTurnFailures,
  findRecoveredTurnFailures,
  readToolInterruption,
  turnStepKind,
} from '@canopy/protocol/remote-control/shell';

export interface TurnGroupCache {
  chatId: string;
  completedGroups: Map<string, RemoteControlChatTurnGroup>;
}

export function createEmptyTurnGroupCache(): TurnGroupCache {
  return { chatId: '', completedGroups: new Map() };
}

function isTerminalStatus(status: RemoteControlChatMessage['status']): boolean {
  return status !== 'streaming';
}

export function isTurnTimerMessage(message: RemoteControlChatMessage): boolean {
  if (message.role !== 'system') {
    return false;
  }
  const parts = message.parts ?? [];
  return parts.length > 0 && parts.every((part) => part.kind === 'turn_timer');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function hasLiveTurnTimer(
  messages: readonly RemoteControlChatMessage[],
): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message) continue;
    if (startsRootTurn(message)) break;
    if (!isTurnTimerMessage(message) || message.status !== 'streaming') {
      continue;
    }
    const live = (message.parts ?? []).some((part) => {
      const data = isRecord(part.data) ? part.data : {};
      return typeof data['completedAt'] !== 'number';
    });
    if (live) {
      return true;
    }
  }
  return false;
}

const TOOL_FAMILY_TO_SUMMARY_FIELD: Readonly<
  Record<
    RemoteControlChatToolFamily,
    keyof NonNullable<RemoteControlChatTurnGroup['summary']>
  >
> = {
  read: 'readCount',
  edit: 'editCount',
  write: 'writeCount',
  plan: 'planCount',
  bash: 'bashCount',
  grep: 'grepCount',
  glob: 'globCount',
  todo: 'todoCount',
  web: 'webCount',
  agent: 'agentCount',
  'ask-user': 'askUserCount',
  'script-output': 'scriptOutputCount',
  claude: 'claudeCount',
  watcher: 'watcherCount',
  canopy: 'canopyCount',
  graph: 'graphCount',
  skill: 'otherCount',
  monitor: 'otherCount',
  'app-advisor': 'otherCount',
  'pipeline-editor': 'otherCount',
  'computer-use': 'computerUseCount',
  unknown: 'otherCount',
};

function summarizeIntermediate(
  intermediate: readonly RemoteControlChatMessage[],
): RemoteControlChatTurnGroup['summary'] {
  const counts: Record<string, number> = {};
  for (const message of intermediate) {
    if (message.text.trim().length > 0) {
      counts['messageCount'] = (counts['messageCount'] ?? 0) + 1;
    }
    for (const part of message.parts ?? []) {
      if (part.kind === 'thinking') {
        const data = isRecord(part.data) ? part.data : {};
        if (
          typeof data['text'] === 'string' &&
          data['text'].trim().length > 0
        ) {
          counts['thinkingCount'] = (counts['thinkingCount'] ?? 0) + 1;
        }
        continue;
      }
      if (part.kind === 'agent') {
        counts['agentCount'] = (counts['agentCount'] ?? 0) + 1;
        continue;
      }
      if (part.kind !== 'tool_use') {
        continue;
      }
      const data = isRecord(part.data) ? part.data : {};
      const toolName =
        typeof data.toolName === 'string'
          ? data.toolName
          : typeof data.name === 'string'
            ? data.name
            : '';
      if (isPlanFileWrite(toolName, data.input)) continue;
      const field = TOOL_FAMILY_TO_SUMMARY_FIELD[part.toolFamily ?? 'unknown'];
      counts[field] = (counts[field] ?? 0) + 1;
    }
  }
  const summary: Record<string, number> = {};
  for (const [field, value] of Object.entries(counts)) {
    if (value > 0) {
      summary[field] = value;
    }
  }
  return Object.keys(summary).length > 0 ? summary : undefined;
}

interface RemoteControlToolResult {
  isError: boolean;
  output?: string;
  interruption?: ToolInterruption;
}

function readResultText(value: Record<string, unknown>): string | undefined {
  return (
    readString(value, 'output') ??
    readString(value, 'content') ??
    readString(value, 'text')
  );
}

function readToolResult(value: unknown): RemoteControlToolResult | undefined {
  let result: unknown = value;
  if (typeof result === 'string') {
    try {
      result = JSON.parse(result);
    } catch {
      return undefined;
    }
  }
  if (!isRecord(result)) return undefined;
  const output = readResultText(result);
  const interruption = readToolInterruption(result['interruption']);
  return {
    isError: result['isError'] === true,
    ...(output === undefined ? {} : { output }),
    ...(interruption === undefined ? {} : { interruption }),
  };
}

function readRemoteControlToolInput(data: Record<string, unknown>): string {
  const raw = data['input'];
  if (typeof raw === 'string') return raw;
  if (raw === undefined || raw === null) return '';
  try {
    return JSON.stringify(raw);
  } catch {
    return '';
  }
}

interface RemoteControlCountedCall {
  toolName: string;
  input: string;
  result?: RemoteControlToolResult;
}

export function computeRemoteControlTurnOutcomes(
  countedMessages: readonly RemoteControlChatMessage[],
  resultMessages: readonly RemoteControlChatMessage[] = countedMessages,
  evidence?: TurnOutcomeEvidence,
  isDenial: (output: string) => boolean = () => false,
): TurnOutcomeCounts {
  const calls = collectCountedCalls(countedMessages, evidence);
  applyTurnResults(calls.byId, resultMessages);
  const counts: TurnOutcomeCounts = {
    blocked: 0,
    failed: calls.failedWithoutId,
    interrupted: calls.interruptedWithoutId,
  };
  calls.byId.forEach((call) => {
    const outcome = classifyTurnStepOutcome(
      call.result,
      deniedResult(call.result, isDenial),
      evidence,
    );
    if (outcome !== undefined) counts[outcome] += 1;
  });
  return counts;
}

export function getRemoteControlTurnOutcomeSteps(
  countedMessages: readonly RemoteControlChatMessage[],
  resultMessages: readonly RemoteControlChatMessage[] = countedMessages,
  evidence?: TurnOutcomeEvidence,
  isDenial: (output: string) => boolean = () => false,
): TurnOutcomeStepDetail[] {
  const calls = collectCountedCalls(countedMessages, evidence);
  applyTurnResults(calls.byId, resultMessages);
  const classified = Array.from(calls.byId, ([toolUseId, call]) => ({
    toolUseId,
    call,
    kind: turnStepKind(call.toolName, call.input),
    outcome: classifyTurnStepOutcome(
      call.result,
      deniedResult(call.result, isDenial),
      evidence,
    ),
    answered: call.result !== undefined,
  }));
  const recovered = findRecoveredTurnFailures(classified);
  const steps: TurnOutcomeStepDetail[] = [];
  classified.forEach((entry) => {
    const { toolUseId, call, outcome } = entry;
    if (outcome === undefined) return;
    const step: TurnOutcomeStepDetail = {
      toolUseId,
      outcome,
      toolName: call.toolName,
      input: call.input,
    };
    if (call.result?.output !== undefined) step.output = call.result.output;
    if (call.result?.interruption !== undefined)
      step.interruption = call.result.interruption;
    if (recovered.has(entry)) step.recovered = true;
    steps.push(step);
  });
  return steps;
}

export function countRemoteControlRecoveredFailures(
  countedMessages: readonly RemoteControlChatMessage[],
  resultMessages: readonly RemoteControlChatMessage[] = countedMessages,
  evidence?: TurnOutcomeEvidence,
  isDenial: (output: string) => boolean = () => false,
): number {
  const calls = collectCountedCalls(countedMessages, evidence);
  applyTurnResults(calls.byId, resultMessages);
  return countRecoveredTurnFailures(
    Array.from(calls.byId.values(), (call) => ({
      kind: turnStepKind(call.toolName, call.input),
      outcome: classifyTurnStepOutcome(
        call.result,
        deniedResult(call.result, isDenial),
        evidence,
      ),
      answered: call.result !== undefined,
    })),
  );
}

function deniedResult(
  result: RemoteControlToolResult | undefined,
  isDenial: (output: string) => boolean,
): boolean {
  return result?.isError === true && isDenial(result.output ?? '');
}

function partData(
  messages: readonly RemoteControlChatMessage[],
  kind: 'tool_use' | 'tool_result',
): Record<string, unknown>[] {
  return messages.flatMap((message) =>
    (message.parts ?? []).flatMap((part) =>
      part.kind === kind ? [isRecord(part.data) ? part.data : {}] : [],
    ),
  );
}

function collectCountedCalls(
  messages: readonly RemoteControlChatMessage[],
  evidence?: TurnOutcomeEvidence,
): {
  byId: Map<string, RemoteControlCountedCall>;
  failedWithoutId: number;
  interruptedWithoutId: number;
} {
  const byId = new Map<string, RemoteControlCountedCall>();
  let failedWithoutId = 0;
  let interruptedWithoutId = 0;
  for (const data of partData(messages, 'tool_use')) {
    const toolName = data['toolName'];
    if (toolName === 'EnterPlanMode' || toolName === 'ExitPlanMode') continue;
    const result = readToolResult(data['result']);
    const toolUseId = data['toolUseId'];
    if (typeof toolUseId === 'string' && toolUseId !== '') {
      const previous = byId.get(toolUseId);
      const resolved = result ?? previous?.result;
      byId.set(toolUseId, {
        toolName:
          previous?.toolName ??
          (typeof toolName === 'string' ? toolName : 'tool'),
        input: previous?.input ?? readRemoteControlToolInput(data),
        ...(resolved ? { result: resolved } : {}),
      });
    } else {
      const outcome = classifyTurnStepOutcome(result, false, evidence);
      if (outcome === 'failed') failedWithoutId += 1;
      if (outcome === 'interrupted') interruptedWithoutId += 1;
    }
  }
  return { byId, failedWithoutId, interruptedWithoutId };
}

function applyTurnResults(
  byId: Map<string, RemoteControlCountedCall>,
  messages: readonly RemoteControlChatMessage[],
): void {
  for (const message of messages) {
    for (const part of message.parts ?? []) {
      if (!isRecord(part.data)) continue;
      const toolUseId = part.data['toolUseId'];
      if (typeof toolUseId !== 'string') continue;
      const call = byId.get(toolUseId);
      if (!call) continue;
      const result =
        part.kind === 'tool_use'
          ? readToolResult(part.data['result'])
          : part.kind === 'tool_result'
            ? readSeparateResult(part.data)
            : undefined;
      if (result) call.result = result;
    }
  }
}

function readSeparateResult(
  data: Record<string, unknown>,
): RemoteControlToolResult | undefined {
  const isError = data['isError'];
  if (typeof isError !== 'boolean') return undefined;
  const output = readResultText(data);
  const interruption = readToolInterruption(data['interruption']);
  return {
    isError,
    ...(output === undefined ? {} : { output }),
    ...(interruption === undefined ? {} : { interruption }),
  };
}

function isExitPlanModeMessage(message: RemoteControlChatMessage): boolean {
  return (message.parts ?? []).some((part) => {
    const data: unknown = part.data;
    if (
      part.kind !== 'tool_use' ||
      typeof data !== 'object' ||
      data === null ||
      !('toolName' in data)
    ) {
      return false;
    }
    return data.toolName === 'ExitPlanMode';
  });
}

function readFailurePartHeadline(
  part: RemoteControlChatPart,
): string | undefined {
  if (part.kind !== 'text' || !isRecord(part.data)) return undefined;
  const { text, providerErrorDetails, sessionResumeFailure } = part.data;
  if (typeof text !== 'string') return undefined;
  if (
    typeof providerErrorDetails === 'string' ||
    readAntigravityVerification(part.data.antigravityVerification)
  )
    return text.trim() || undefined;
  if (readSessionResumeFailure(sessionResumeFailure))
    return text.replace(/^Error: /, '').trim() || undefined;
  return undefined;
}

export function readStructuredChatFailureHeadline(
  message: RemoteControlChatMessage,
): string | undefined {
  for (const part of message.parts ?? []) {
    const headline = readFailurePartHeadline(part);
    if (headline !== undefined) return headline;
  }
  return undefined;
}

function hasDisplayText(message: RemoteControlChatMessage): boolean {
  return (
    message.text.trim().length > 0 ||
    (message.parts ?? []).some(
      (part) =>
        part.kind === 'text' &&
        isRecord(part.data) &&
        (isClaudeAiCreditsFallbackErrorCode(part.data['errorCode']) ||
          isCodexAccountModelAccessFailure(part.data['modelAccessFailure']) ||
          readFailurePartHeadline(part) !== undefined),
    )
  );
}

function isSystemTextMessage(message: RemoteControlChatMessage): boolean {
  return (
    message.role === 'system' &&
    (hasDisplayText(message) ||
      (message.parts ?? []).some(
        (part) =>
          part.kind === 'account_switch' ||
          part.kind === 'mods_skipped' ||
          part.kind === 'voice_turn' ||
          (isRemoteControlChatOriginMarkerKind(part.kind) &&
            part.kind !== 'safety_denial'),
      ))
  );
}

const TASK_MANAGEMENT_TOOLS = new Set([
  'TaskCreate',
  'TaskUpdate',
  'TaskList',
  'TaskGet',
  'TodoWrite',
]);

function hasImagePart(message: RemoteControlChatMessage): boolean {
  return (message.parts ?? []).some((part) => part.kind === 'image');
}

function isTaskManagementMessage(message: RemoteControlChatMessage): boolean {
  const parts = message.parts ?? [];
  return (
    message.text.trim().length === 0 &&
    parts.length > 0 &&
    parts.every((part) => {
      if (part.kind !== 'tool_use') return false;
      const data = isRecord(part.data) ? part.data : {};
      return (
        typeof data['toolName'] === 'string' &&
        TASK_MANAGEMENT_TOOLS.has(data['toolName'])
      );
    })
  );
}

function splitFinal(assistant: readonly RemoteControlChatMessage[]): {
  intermediate: RemoteControlChatMessage[];
  final: RemoteControlChatMessage[];
} {
  const hasNotices = assistant.some(isSystemTextMessage);
  let finalStart = assistant.length;
  let finalEnd = assistant.length;
  for (let i = assistant.length - 1; i >= 0; i--) {
    if (hasNotices && isSystemTextMessage(assistant[i])) continue;
    if (
      hasDisplayText(assistant[i]) ||
      hasImagePart(assistant[i]) ||
      isExitPlanModeMessage(assistant[i])
    ) {
      finalStart = i;
      finalEnd = i + 1;
      break;
    }
  }
  if (finalStart < assistant.length) {
    for (let i = finalStart - 1; i >= 0; i--) {
      const message = assistant[i];
      if (hasNotices && isSystemTextMessage(message)) continue;
      if (
        hasDisplayText(message) ||
        hasImagePart(message) ||
        isExitPlanModeMessage(message) ||
        isTaskManagementMessage(message)
      ) {
        finalStart = i;
        continue;
      }
      break;
    }
  }
  if (!hasNotices && !assistant.some(isPersonSteerMessage))
    return {
      intermediate: [
        ...assistant.slice(0, finalStart),
        ...assistant.slice(finalEnd),
      ],
      final: assistant.slice(finalStart, finalEnd),
    };
  const staysInCollapsedTurn = (message: RemoteControlChatMessage): boolean =>
    isSystemTextMessage(message) || isPersonSteerMessage(message);
  return {
    intermediate: [
      ...assistant.slice(0, finalStart),
      ...assistant.slice(finalEnd),
    ].filter((message) => !staysInCollapsedTurn(message)),
    final: assistant.filter(
      (message, index) =>
        staysInCollapsedTurn(message) ||
        (index >= finalStart && index < finalEnd),
    ),
  };
}

function isPersonSteerMessage(message: RemoteControlChatMessage): boolean {
  return (
    message.role === 'user' &&
    message.continuesTurn === true &&
    message.agentSent === undefined &&
    message.watcherFired === undefined &&
    (message.parts ?? []).some(
      (part) =>
        part.kind === 'steering' &&
        !(
          isRecord(part.data) &&
          (part.data['startsTurn'] === true ||
            part.data['answersQuestion'] === true)
        ),
    )
  );
}

export function isTurnReplyMessage(message: RemoteControlChatMessage): boolean {
  return message.role !== 'user';
}

const SAVED_ERROR_PREFIX = 'Error: ';

function withoutFailureEchoes(
  assistant: RemoteControlChatMessage[],
): RemoteControlChatMessage[] {
  const failures = new Set<string>();
  for (const message of assistant) {
    if (message.role === 'assistant' && message.status === 'failed') {
      const text = message.text.trim();
      if (text.length > 0) failures.add(text);
    }
  }
  if (failures.size === 0) return assistant;
  return assistant.filter(
    (message) =>
      message.role !== 'system' ||
      (message.parts?.length ?? 0) > 0 ||
      !message.text.startsWith(SAVED_ERROR_PREFIX) ||
      !failures.has(message.text.slice(SAVED_ERROR_PREFIX.length).trim()),
  );
}

function groupsEqual(
  a: RemoteControlChatTurnGroup,
  b: RemoteControlChatTurnGroup,
): boolean {
  if (a.userMessageId !== b.userMessageId) return false;
  if (a.complete !== b.complete) return false;
  if (a.revertedAt !== b.revertedAt) return false;
  if (a.revertedPreview !== b.revertedPreview) return false;
  if (JSON.stringify(a.wake) !== JSON.stringify(b.wake)) return false;
  if (!arraysEqual(a.intermediateMessageIds, b.intermediateMessageIds)) {
    return false;
  }
  if (!arraysEqual(a.finalMessageIds, b.finalMessageIds)) return false;
  if (!arraysEqual(a.expandedMessageIds ?? [], b.expandedMessageIds ?? [])) {
    return false;
  }
  if (!arraysEqual(a.leadingMessageIds ?? [], b.leadingMessageIds ?? [])) {
    return false;
  }
  return JSON.stringify(a.summary) === JSON.stringify(b.summary);
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

interface RawTurn {
  userMessageId: string;
  assistant: RemoteControlChatMessage[];
  timers: RemoteControlChatMessage[];
  complete: boolean;
  wake?: NonNullable<RemoteControlChatTurnGroup['wake']>;
  leading?: RemoteControlChatMessage[];
}

function canonicalTimerAnchor(
  message: RemoteControlChatMessage,
): string | undefined {
  const data = isRecord(message.parts?.[0]?.data) ? message.parts[0].data : {};
  return typeof data['turnId'] === 'string' &&
    typeof data['userMessageId'] === 'string'
    ? data['userMessageId']
    : undefined;
}

function readString(value: unknown, field: string): string | undefined {
  if (!isRecord(value)) return undefined;
  const property = value[field];
  return typeof property === 'string' ? property : undefined;
}

function wakeCause(
  message: RemoteControlChatMessage,
  turnsByUserMessageId: ReadonlyMap<string, RawTurn>,
): Record<string, unknown> | undefined {
  if (!isTurnTimerMessage(message)) return undefined;
  const data = message.parts?.[0]?.data;
  if (!isRecord(data) || typeof data['turnId'] !== 'string') return undefined;
  let spawnedBy: unknown = data['spawnedBy'];
  if (typeof spawnedBy === 'string') {
    try {
      spawnedBy = JSON.parse(spawnedBy);
    } catch {
      spawnedBy = undefined;
    }
  }
  const anchor = readString(data, 'userMessageId');
  return isRecord(spawnedBy) &&
    (anchor === undefined ||
      !turnsByUserMessageId.has(anchor) ||
      spawnedBy['toolsLoaded'] === true)
    ? spawnedBy
    : undefined;
}

function toolCallsById(
  messages: readonly RemoteControlChatMessage[],
): Map<string, { taskLabel?: string; userMessageId?: string }> {
  const calls = new Map<
    string,
    { taskLabel?: string; userMessageId?: string }
  >();
  let prompt: string | undefined;
  for (const message of messages) {
    if (startsRootTurn(message)) prompt = message.messageId;
    for (const part of message.parts ?? []) {
      if (part.kind !== 'tool_use') continue;
      const toolUseId = readString(part.data, 'toolUseId');
      if (toolUseId === undefined) continue;
      const rawInput = isRecord(part.data) ? part.data['input'] : undefined;
      let input: unknown = rawInput;
      if (typeof rawInput === 'string') {
        try {
          input = JSON.parse(rawInput);
        } catch {
          input = undefined;
        }
      }
      const taskLabel =
        readString(input, 'description') ??
        readString(input, 'command')?.split('\n')[0] ??
        readString(input, 'prompt')?.split('\n')[0];
      calls.set(toolUseId, {
        ...(taskLabel ? { taskLabel: taskLabel.slice(0, 120) } : {}),
        ...(prompt === undefined ? {} : { userMessageId: prompt }),
      });
    }
  }
  return calls;
}

function startsRootTurn(message: RemoteControlChatMessage): boolean {
  return message.role === 'user' && message.continuesTurn !== true;
}

function partitionTurns(
  messages: readonly RemoteControlChatMessage[],
): RawTurn[] {
  const turns: RawTurn[] = [];
  let toolCalls:
    | Map<string, { taskLabel?: string; userMessageId?: string }>
    | undefined;
  const turnsByUserMessageId = new Map<string, RawTurn>();
  const continuations = new Map<string, RawTurn>();
  let current: RawTurn | null = null;
  const leading: RemoteControlChatMessage[] = [];
  for (const message of messages) {
    if (startsRootTurn(message)) {
      if (current) {
        current.complete = true;
      }
      current = {
        userMessageId: message.messageId,
        assistant: [],
        timers: [],
        complete: true,
      };
      turns.push(current);
      turnsByUserMessageId.set(message.messageId, current);
      continue;
    }
    const spawnedBy = wakeCause(message, turnsByUserMessageId);
    if (spawnedBy !== undefined) {
      if (current) current.complete = true;
      const toolUseId = readString(spawnedBy, 'toolUseId');
      toolCalls ??= toolCallsById(messages);
      const call =
        toolUseId === undefined ? undefined : toolCalls.get(toolUseId);
      const spawningUserMessageId =
        call?.userMessageId ??
        (spawnedBy['toolsLoaded'] === true
          ? canonicalTimerAnchor(message)
          : undefined);
      current = {
        userMessageId: message.messageId,
        assistant: [],
        timers: [message],
        complete: isTerminalStatus(message.status),
        wake: {
          ...(call?.taskLabel === undefined
            ? {}
            : { taskLabel: call.taskLabel }),
          ...(spawningUserMessageId === undefined
            ? {}
            : { spawningUserMessageId }),
          ...(call === undefined ? {} : { spawningToolUseId: toolUseId }),
          ...(spawnedBy['event'] === true ? { event: true } : {}),
          ...(spawnedBy['scheduled'] === true ? { scheduled: true } : {}),
          ...(spawnedBy['toolsLoaded'] === true ? { toolsLoaded: true } : {}),
          ...(spawnedBy['peerMessage'] === true ? { peerMessage: true } : {}),
        },
      };
      turns.push(current);
      const anchor = canonicalTimerAnchor(message);
      if (spawnedBy['toolsLoaded'] === true && anchor !== undefined)
        continuations.set(anchor, current);
      continue;
    }
    if (!current) {
      if (
        message.role === 'system' &&
        (message.parts ?? []).some((part) =>
          isRemoteControlChatOriginMarkerKind(part.kind),
        )
      ) {
        leading.push(message);
      }
      continue;
    }
    const anchor = isTurnTimerMessage(message)
      ? canonicalTimerAnchor(message)
      : undefined;
    const anchored =
      anchor === undefined
        ? undefined
        : (continuations.get(anchor) ?? turnsByUserMessageId.get(anchor));
    const turn =
      anchored === undefined ||
      (current.wake !== undefined && anchored !== current)
        ? current
        : anchored;
    if (isTurnTimerMessage(message)) {
      turn.timers.push(message);
    } else {
      turn.assistant.push(message);
    }
    if (!isTerminalStatus(message.status)) {
      turn.complete = false;
    }
  }
  const first = turns[0];
  if (first && leading.length > 0) first.leading = leading;
  return turns;
}

export function computeIncrementalTurnGroups(
  chatId: string,
  messages: readonly RemoteControlChatMessage[],
  cache: TurnGroupCache,
  latestTurnActive = false,
): RemoteControlChatTurnGroup[] {
  if (cache.chatId !== chatId) {
    cache.chatId = chatId;
    cache.completedGroups = new Map();
  }

  const turns = partitionTurns(messages);
  const nextCompleted = new Map<string, RemoteControlChatTurnGroup>();

  const result = turns.map((turn, index): RemoteControlChatTurnGroup => {
    const complete =
      turn.complete && (!latestTurnActive || index < turns.length - 1);
    const dedupedAssistant = withoutFailureEchoes(turn.assistant);
    const { intermediate, final } = splitFinal(dedupedAssistant);
    const visibleIntermediate = complete ? intermediate : [];
    const visibleFinal = complete ? final : dedupedAssistant;
    const group: RemoteControlChatTurnGroup = {
      userMessageId: turn.userMessageId,
      ...(turn.wake === undefined ? {} : { wake: turn.wake }),
      ...(turn.leading === undefined
        ? {}
        : { leadingMessageIds: turn.leading.map((m) => m.messageId) }),
      intermediateMessageIds: visibleIntermediate.map((m) => m.messageId),
      finalMessageIds: [
        ...visibleFinal.map((m) => m.messageId),
        ...turn.timers.map((m) => m.messageId),
      ],
      expandedMessageIds: [
        ...dedupedAssistant.map((m) => m.messageId),
        ...turn.timers.map((m) => m.messageId),
      ],
      complete,
      summary: summarizeIntermediate(visibleIntermediate),
    };

    if (!complete) {
      return group;
    }

    const cached = cache.completedGroups.get(turn.userMessageId);
    const resolved = cached && groupsEqual(cached, group) ? cached : group;
    nextCompleted.set(turn.userMessageId, resolved);
    return resolved;
  });

  cache.completedGroups = nextCompleted;
  return result;
}

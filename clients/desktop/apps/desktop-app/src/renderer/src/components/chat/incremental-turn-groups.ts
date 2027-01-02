/// <reference lib="es2021.weakref" />

import type { ChatMessage } from '@/stores/chatStore';
import type { AgentUsage } from '@canopy/desktop-shared/types';
import type { AuthDependencyFailure } from '@canopy/protocol/auth-recovery';
import {
  mergeToolResultsIncremental,
  type DisplayMergeCache,
} from '@canopy/agent-transcript/lib/message-transforms';
import { reorderMessagesForDisplay } from './message-transforms';
import {
  groupIntoTurns,
  TASK_MGMT_TOOLS,
} from '@canopy/desktop-shared/lib/turn-utils';
import type { DisplayBlock, TurnGroup, TurnGroupOrMessage } from './types';
import { beginTranscriptPerformanceStage } from '@/lib/transcript-performance';

export function hasForkableAssistantContent(group: TurnGroup): boolean {
  return group.assistantMessages.some((m) =>
    m.blocks.some(
      (b) =>
        b.type !== 'turn_timer' &&
        !(b.type === 'tool_use' && TASK_MGMT_TOOLS.has(b.toolName)),
    ),
  );
}

export function findLastForkableTurnGroupIndex(
  turnGroups: TurnGroupOrMessage[],
): number {
  for (let i = turnGroups.length - 1; i >= 0; i--) {
    const item = turnGroups[i];
    if (
      item.kind === 'turn-group' &&
      item.userMessage.role === 'user' &&
      item.isComplete &&
      hasForkableAssistantContent(item)
    ) {
      return i;
    }
  }
  return -1;
}

export function searchTurnGroupId(
  turnGroups: readonly TurnGroupOrMessage[],
  selection:
    | { turnId: string; messageId: string; renderMessageId?: string }
    | null
    | undefined,
): string | undefined {
  if (!selection) return undefined;
  const target = selection.renderMessageId ?? selection.messageId;
  for (const item of turnGroups) {
    if (
      item.kind === 'turn-group' &&
      item.assistantMessages.some((message) => message.id === target)
    )
      return item.userMessage.id;
  }
  return selection.turnId;
}

export interface TurnGroupCache {
  chatId: string;
  completedGroups: Map<string, TurnGroup>;
  merge: DisplayMergeCache | undefined;
}

export function createEmptyTurnGroupCache(): TurnGroupCache {
  return { chatId: '', completedGroups: new Map(), merge: undefined };
}

function usageMatch(
  a: AgentUsage | undefined,
  b: AgentUsage | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.apiCalls === b.apiCalls &&
    a.toolUses === b.toolUses &&
    a.contextTokens === b.contextTokens &&
    a.outputTokens === b.outputTokens &&
    a.durationMs === b.durationMs &&
    a.model === b.model &&
    a.contextWindow === b.contextWindow &&
    a.cacheReadInputTokens === b.cacheReadInputTokens &&
    a.cacheCreationInputTokens === b.cacheCreationInputTokens
  );
}

function authFailureMatch(
  a: AuthFailureFields | undefined,
  b: AuthFailureFields | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.authFailure === b.authFailure && a.authFailures === b.authFailures) {
    return true;
  }
  return (
    JSON.stringify([a.authFailure, a.authFailures]) ===
    JSON.stringify([b.authFailure, b.authFailures])
  );
}

interface AuthFailureFields {
  authFailure?: AuthDependencyFailure;
  authFailures?: AuthDependencyFailure[];
}

function resultMatch(
  a: ({ output: string; isError: boolean } & AuthFailureFields) | undefined,
  b: ({ output: string; isError: boolean } & AuthFailureFields) | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.output === b.output && a.isError === b.isError && authFailureMatch(a, b)
  );
}

function agentsStatesMatch(
  a: Record<string, { status: string; message?: string | null }>,
  b: Record<string, { status: string; message?: string | null }>,
): boolean {
  if (a === b) return true;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    const av = a[key];
    const bv = b[key];
    if (!bv) return false;
    if (av.status !== bv.status) return false;
    if ((av.message ?? null) !== (bv.message ?? null)) return false;
  }
  return true;
}

const FIELD_COMPARED_BLOCK_TYPES = new Set<DisplayBlock['type']>([
  'text',
  'thinking',
  'agent',
  'codex_agent',
  'tool_use',
  'workflow',
]);

function blocksMatch(a: DisplayBlock[], b: DisplayBlock[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const blkA = a[i];
    const blkB = b[i];
    if (blkA === blkB) continue;
    if (blkA.type !== blkB.type) return false;
    if (blkA.type === 'text' && blkB.type === 'text') {
      if (
        blkA.text !== blkB.text ||
        blkA.errorCode !== blkB.errorCode ||
        (blkA.antigravityVerification === undefined) !==
          (blkB.antigravityVerification === undefined) ||
        blkA.antigravityVerification?.url !==
          blkB.antigravityVerification?.url ||
        blkA.providerErrorDetails !== blkB.providerErrorDetails ||
        (blkA.modelAccessFailure !== blkB.modelAccessFailure &&
          JSON.stringify(blkA.modelAccessFailure) !==
            JSON.stringify(blkB.modelAccessFailure))
      )
        return false;
      if (
        (blkA.asyncQuestion !== blkB.asyncQuestion &&
          JSON.stringify(blkA.asyncQuestion) !==
            JSON.stringify(blkB.asyncQuestion)) ||
        (blkA.asyncQuestionAnswer !== blkB.asyncQuestionAnswer &&
          JSON.stringify(blkA.asyncQuestionAnswer) !==
            JSON.stringify(blkB.asyncQuestionAnswer))
      )
        return false;
      if (!authFailureMatch(blkA, blkB)) return false;
    }
    if (blkA.type === 'thinking' && blkB.type === 'thinking') {
      if (blkA.text !== blkB.text) return false;
    }
    if (blkA.type === 'agent' && blkB.type === 'agent') {
      if (!resultMatch(blkA.result, blkB.result)) return false;
      if (!resultMatch(blkA.taskOutputResult, blkB.taskOutputResult)) {
        return false;
      }
      if (!usageMatch(blkA.usage, blkB.usage)) return false;
      if (!blocksMatch(blkA.subBlocks, blkB.subBlocks)) return false;
    }
    if (blkA.type === 'codex_agent' && blkB.type === 'codex_agent') {
      if (blkA.agentBlockId !== blkB.agentBlockId) return false;
      if (blkA.status !== blkB.status) return false;
      if (blkA.prompt !== blkB.prompt) return false;
      if (blkA.displayName !== blkB.displayName) return false;
      if (blkA.description !== blkB.description) return false;
      if (blkA.model !== blkB.model) return false;
      if (blkA.reasoningEffort !== blkB.reasoningEffort) return false;
      if (!agentsStatesMatch(blkA.agentsStates, blkB.agentsStates)) {
        return false;
      }
      if (!usageMatch(blkA.usage, blkB.usage)) return false;
      if (!blocksMatch(blkA.subBlocks, blkB.subBlocks)) return false;
    }
    if (blkA.type === 'tool_use' && blkB.type === 'tool_use') {
      if (blkA.toolUseId !== blkB.toolUseId) return false;
      if (blkA.toolName !== blkB.toolName) return false;
      if (blkA.input !== blkB.input) return false;
      if (!resultMatch(blkA.result, blkB.result)) return false;
    }
    if (blkA.type === 'workflow' && blkB.type === 'workflow') {
      if (blkA.toolUseId !== blkB.toolUseId) return false;
      if (blkA.workflowName !== blkB.workflowName) return false;
      if (blkA.summary !== blkB.summary) return false;
      if (blkA.runId !== blkB.runId) return false;
      if (blkA.transcriptDir !== blkB.transcriptDir) return false;
      if (!resultMatch(blkA.result, blkB.result)) return false;
    }
    if (!FIELD_COMPARED_BLOCK_TYPES.has(blkA.type)) {
      if (JSON.stringify(blkA) !== JSON.stringify(blkB)) return false;
    }
  }
  return true;
}

function sameIds(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === b) return true;
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((id, i) => id === right[i]);
}

function botSilentMark(message: object): string {
  const silent: unknown = Reflect.get(message, 'silent');
  const input: unknown = Reflect.get(message, 'silentInput');
  return silent === true ? `silent:${String(input)}` : '';
}

function turnGroupsMatch(a: TurnGroup, b: TurnGroup): boolean {
  if (a === b) return true;
  if (a.isComplete !== b.isComplete) return false;
  if (!blocksMatch(a.userMessage.blocks, b.userMessage.blocks)) return false;
  if (
    a.timerMessage.id !== b.timerMessage.id ||
    !blocksMatch(a.timerMessage.blocks, b.timerMessage.blocks) ||
    !sameIds(a.foldedTimerIds, b.foldedTimerIds)
  ) {
    return false;
  }
  if (a.assistantMessages.length !== b.assistantMessages.length) return false;
  for (let i = 0; i < a.assistantMessages.length; i++) {
    if (a.assistantMessages[i].id !== b.assistantMessages[i].id) return false;
    if (
      botSilentMark(a.assistantMessages[i]) !==
      botSilentMark(b.assistantMessages[i])
    ) {
      return false;
    }
    if (
      !blocksMatch(a.assistantMessages[i].blocks, b.assistantMessages[i].blocks)
    ) {
      return false;
    }
  }
  return true;
}

function sameTurnRevision(cached: TurnGroup, next: TurnGroup): boolean {
  if (
    cached.isComplete !== next.isComplete ||
    cached.userMessage !== next.userMessage ||
    cached.timerMessage !== next.timerMessage ||
    !sameIds(cached.foldedTimerIds, next.foldedTimerIds) ||
    cached.assistantMessages.length !== next.assistantMessages.length
  ) {
    return false;
  }
  for (let index = 0; index < next.assistantMessages.length; index += 1) {
    if (cached.assistantMessages[index] !== next.assistantMessages[index]) {
      return false;
    }
  }
  return true;
}

interface SettledPage extends TurnGroupCache {
  agentUsage: Record<string, AgentUsage> | undefined;
  groups: TurnGroupOrMessage[];
}
const MAX_SETTLED_PAGES = 12;
const settledPages = new WeakMap<ChatMessage[], SettledPage>();
const pageOrder: WeakRef<ChatMessage[]>[] = [];

export function computeIncrementalTurnGroups(
  chatId: string,
  messages: ChatMessage[],
  agentUsage: Record<string, AgentUsage> | undefined,
  cache: TurnGroupCache,
  trailingTurnSettled = false,
  compactedTurnIds?: ReadonlySet<string>,
): TurnGroupOrMessage[] {
  const finishPerformanceStage = beginTranscriptPerformanceStage(
    'turn_grouping',
    { messages: messages.length },
  );
  const reusable =
    trailingTurnSettled && !compactedTurnIds?.size && messages.length > 0;
  const previous = reusable ? settledPages.get(messages) : undefined;
  if (previous?.chatId === chatId && previous.agentUsage === agentUsage) {
    cache.chatId = chatId;
    cache.completedGroups = previous.completedGroups;
    cache.merge = previous.merge;
    finishPerformanceStage({ groups: previous.groups.length });
    return previous.groups;
  }
  if (cache.chatId !== chatId) {
    cache.chatId = chatId;
    cache.completedGroups = new Map();
    cache.merge = undefined;
  }

  const merge = mergeToolResultsIncremental(
    reorderMessagesForDisplay(
      messages,
      compactedTurnIds === undefined ? {} : { compactedTurnIds },
    ),
    agentUsage,
    cache.merge,
  );
  cache.merge = merge;
  const groups = groupIntoTurns(merge.output, { trailingTurnSettled });

  const nextCompleted = new Map<string, TurnGroup>();
  const result: TurnGroupOrMessage[] = groups.map(
    (group: TurnGroupOrMessage): TurnGroupOrMessage => {
      if (group.kind === 'turn-group' && group.isComplete) {
        const key = group.userMessage.id;
        const cached = cache.completedGroups.get(key);
        const resolved: TurnGroup =
          cached &&
          (sameTurnRevision(cached, group) || turnGroupsMatch(cached, group))
            ? cached
            : group;
        nextCompleted.set(key, resolved);
        return resolved;
      }
      return group;
    },
  );

  cache.completedGroups = nextCompleted;
  if (reusable) {
    if (!previous) {
      if (pageOrder.length >= MAX_SETTLED_PAGES) {
        const oldest = pageOrder.shift()?.deref();
        if (oldest) settledPages.delete(oldest);
      }
      pageOrder.push(new WeakRef(messages));
    }
    settledPages.set(messages, { ...cache, agentUsage, groups: result });
  }
  finishPerformanceStage({ groups: result.length });
  return result;
}

export function rowIdsByTurnGroup(
  messages: readonly ChatMessage[],
  items: readonly TurnGroupOrMessage[],
  cache: Map<string, readonly string[]> = new Map(),
): ReadonlyMap<string, readonly string[]> {
  const groupIds = new Set(
    items.flatMap((item) =>
      item.kind === 'turn-group' ? [item.userMessage.id] : [],
    ),
  );
  const rows = new Map<string, string[]>();
  let owner: string | undefined;
  for (const message of messages) {
    if (groupIds.has(message.id)) {
      owner = message.id;
      continue;
    }
    if (groupIds.has(`${message.id}:wake`)) {
      owner = `${message.id}:wake`;
      continue;
    }
    if (owner === undefined) continue;
    const owned = rows.get(owner);
    if (owned) owned.push(message.id);
    else rows.set(owner, [message.id]);
  }
  for (const [groupId, ids] of rows) {
    const previous = cache.get(groupId);
    if (
      previous === undefined ||
      previous.length !== ids.length ||
      previous.some((id, index) => id !== ids[index])
    )
      cache.set(groupId, ids);
  }
  for (const groupId of cache.keys())
    if (!rows.has(groupId)) cache.delete(groupId);
  return cache;
}

export function runPromptIdsByTurnGroup(
  messages: readonly ChatMessage[],
  rowIds: ReadonlyMap<string, readonly string[]>,
  cache: Map<string, readonly string[]> = new Map(),
): ReadonlyMap<string, readonly string[]> {
  const promptByTimer = new Map<string, string>();
  for (const message of messages) {
    const block = message.blocks[0];
    if (block?.type === 'turn_timer' && block.userMessageId !== undefined)
      promptByTimer.set(message.id, block.userMessageId);
  }
  const seen = new Set<string>();
  for (const [groupId, ids] of rowIds) {
    const prompts = [
      ...new Set(
        ids.flatMap((id) => {
          const prompt = promptByTimer.get(id);
          return prompt === undefined ? [] : [prompt];
        }),
      ),
    ];
    if (prompts.length === 0) continue;
    seen.add(groupId);
    const previous = cache.get(groupId);
    if (
      previous === undefined ||
      previous.length !== prompts.length ||
      previous.some((id, index) => id !== prompts[index])
    )
      cache.set(groupId, prompts);
  }
  for (const groupId of cache.keys())
    if (!seen.has(groupId)) cache.delete(groupId);
  return cache;
}

export interface IndexedRunDenials {
  readonly sources: readonly (readonly string[])[];
  readonly denied: readonly string[];
}

export function indexedRunDenialsByTurnGroup(
  runPromptIds: ReadonlyMap<string, readonly string[]>,
  deniedByPrompt: (promptId: string) => readonly string[] | undefined,
  cache: Map<string, IndexedRunDenials> = new Map(),
): ReadonlyMap<string, readonly string[]> {
  const result = new Map<string, readonly string[]>();
  for (const [groupId, prompts] of runPromptIds) {
    const sources = prompts.flatMap((prompt) => {
      const denied = deniedByPrompt(prompt);
      return denied === undefined || denied.length === 0 ? [] : [denied];
    });
    const [only] = sources;
    if (only === undefined) continue;
    const previous = cache.get(groupId);
    const denied =
      sources.length === 1
        ? only
        : previous !== undefined &&
            previous.sources.length === sources.length &&
            previous.sources.every((list, index) => list === sources[index])
          ? previous.denied
          : [...new Set(sources.flat())];
    cache.set(groupId, { sources, denied });
    result.set(groupId, denied);
  }
  for (const groupId of cache.keys())
    if (!result.has(groupId)) cache.delete(groupId);
  return result;
}

export function wakeGroupPromptRuns(
  items: readonly TurnGroupOrMessage[],
  runPromptIds: ReadonlyMap<string, readonly string[]>,
): {
  promptsWithLaterRuns: ReadonlySet<string>;
  recordPromptByGroup: ReadonlyMap<string, string>;
} {
  const latestGroup = new Map<string, TurnGroup>();
  for (const item of items) {
    if (item.kind !== 'turn-group') continue;
    const head = item.userMessage.blocks[0];
    if (head?.type !== 'wake_boundary') continue;
    if (head.toolsLoaded === true && head.spawningUserMessageId !== undefined)
      latestGroup.set(head.spawningUserMessageId, item);
    for (const prompt of runPromptIds.get(item.userMessage.id) ?? [])
      latestGroup.set(prompt, item);
  }
  const recordPromptByGroup = new Map<string, string>();
  for (const [prompt, group] of latestGroup) {
    const owner = group.timerMessage.blocks[0];
    if (owner?.type === 'turn_timer' && owner.userMessageId === prompt)
      recordPromptByGroup.set(group.userMessage.id, prompt);
  }
  return {
    promptsWithLaterRuns: new Set(latestGroup.keys()),
    recordPromptByGroup,
  };
}

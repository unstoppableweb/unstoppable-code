import {
  settledToolInterruption,
  supersedeToolInterruptions,
} from '../settlement';
import { isUserTurnBoundary } from './turn-boundary';
import { parseAgentSentInfo } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import { normalizeCommandReadToolBlock } from './command-read-display';
import type {
  AgentUsage,
  CodexAgentCallBlock,
  PersistedChatBlock as ChatBlock,
  PersistedChatMessage as ChatMessage,
} from '../types';
import type {
  DisplayBlock,
  DisplayMessage,
  ToolResult,
} from '../message-display';
import {
  isWorkflowLaunchReceipt,
  parseWorkflowReceipt,
  extractWorkflowNameFromScript,
} from './workflow-receipt';
import { claudeLaunchedAgentId, isPendingTaskOutput } from './claude-agent-id';

function isEmptyThinkingBlock(block: ChatBlock | DisplayBlock): boolean {
  return block.type === 'thinking' && block.text.trim().length === 0;
}

function toUnknown(value: unknown): unknown {
  return value;
}

function parseJsonObject(input: string): object | null {
  try {
    const parsed = toUnknown(JSON.parse(input));
    return parsed !== null && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function getObjectStringField(
  value: object,
  field: string,
): string | undefined {
  const property = toUnknown(Reflect.get(value, field));
  return typeof property === 'string' ? property : undefined;
}

export function getJsonStringField(
  input: string,
  field: string,
): string | undefined {
  const parsed = parseJsonObject(input);
  return parsed ? getObjectStringField(parsed, field) : undefined;
}

function parseAgentBlock(
  block: {
    type: 'tool_use';
    toolUseId: string;
    toolName: string;
    input: string;
  },
  result: ToolResult | undefined,
  subBlocks: DisplayBlock[],
  usage?: AgentUsage,
): DisplayBlock {
  const parsed = parseJsonObject(block.input);
  if (!parsed) {
    return { ...block, result };
  }
  return {
    type: 'agent',
    toolUseId: block.toolUseId,
    subagentType: getObjectStringField(parsed, 'subagent_type') ?? 'Agent',
    description: getObjectStringField(parsed, 'description') ?? '',
    prompt: getObjectStringField(parsed, 'prompt') ?? '',
    runInBackground:
      toUnknown(Reflect.get(parsed, 'run_in_background')) === true,
    result,
    subBlocks,
    ...(usage ? { usage } : {}),
  };
}

function parseWorkflowBlock(
  block: {
    type: 'tool_use';
    toolUseId: string;
    toolName: string;
    input: string;
  },
  result: ToolResult | undefined,
): DisplayBlock {
  let workflowName = 'Workflow';
  const parsed = parseJsonObject(block.input);
  if (parsed) {
    const script = getObjectStringField(parsed, 'script');
    if (script) {
      workflowName = extractWorkflowNameFromScript(script) ?? 'Workflow';
    }
  }

  const receipt =
    result && isWorkflowLaunchReceipt(result.output)
      ? parseWorkflowReceipt(result.output)
      : undefined;

  return {
    type: 'workflow',
    toolUseId: block.toolUseId,
    workflowName,
    summary: receipt?.summary ?? '',
    ...(receipt?.runId ? { runId: receipt.runId } : {}),
    ...(receipt?.transcriptDir ? { transcriptDir: receipt.transcriptDir } : {}),
    ...(result ? { result } : {}),
  };
}

function resolveSendMessageRecipient(
  input: string,
  recipientByAgentId: Map<string, string>,
): string | undefined {
  const targetAgentId = getJsonStringField(input, 'to');
  return targetAgentId ? recipientByAgentId.get(targetAgentId) : undefined;
}

function decorateSendMessageBlock(
  block: {
    type: 'tool_use';
    toolUseId: string;
    toolName: string;
    input: string;
  },
  result: ToolResult | undefined,
  recipientByAgentId: Map<string, string>,
): DisplayBlock {
  const resolvedRecipient = resolveSendMessageRecipient(
    block.input,
    recipientByAgentId,
  );
  return {
    ...block,
    result,
    ...(resolvedRecipient ? { resolvedRecipient } : {}),
  };
}

function normalizeCodexAgentDisplayPart(value: string | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

function codexAgentTaskTitle(block: CodexAgentCallBlock): string {
  for (const threadId of block.receiverThreadIds) {
    const path = block.receiverAgents?.[threadId]?.agentPath;
    const taskName = path?.split('/').filter(Boolean).pop()?.trim();
    if (!taskName) continue;
    return taskName
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .split(/[_\s-]+/)
      .filter(Boolean)
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(' ');
  }
  return '';
}

function formatCodexAgentDisplayName(block: CodexAgentCallBlock): string {
  const receivers = block.receiverAgents ?? {};

  for (const threadId of block.receiverThreadIds) {
    const receiver = receivers[threadId];
    const role = normalizeCodexAgentDisplayPart(receiver?.role);
    const nickname = normalizeCodexAgentDisplayPart(receiver?.nickname);
    if (role.length > 0 && nickname.length > 0) {
      return `${nickname} (${role})`;
    }
  }

  for (const threadId of block.receiverThreadIds) {
    const role = normalizeCodexAgentDisplayPart(receivers[threadId]?.role);
    if (role.length > 0) {
      return role;
    }
  }

  for (const threadId of block.receiverThreadIds) {
    const nickname = normalizeCodexAgentDisplayPart(
      receivers[threadId]?.nickname,
    );
    if (nickname.length > 0) {
      return nickname;
    }
  }

  const taskTitle = codexAgentTaskTitle(block);
  if (taskTitle) return taskTitle;

  return block.receiverThreadIds.length > 1
    ? `Codex (${String(block.receiverThreadIds.length)})`
    : 'Codex';
}

function parseCodexAgentBlock(
  block: CodexAgentCallBlock,
  subBlocks: DisplayBlock[],
  usage?: AgentUsage,
): DisplayBlock {
  const displayName = formatCodexAgentDisplayName(block);
  const taskTitle = codexAgentTaskTitle(block);
  const receiver =
    block.receiverThreadIds.length === 1
      ? block.receiverAgents?.[block.receiverThreadIds[0]]
      : undefined;
  const model = receiver?.model ?? block.model;
  const reasoningEffort = receiver?.reasoningEffort ?? block.reasoningEffort;

  let description = '';
  const promptLines = block.prompt.split(/\r?\n/);
  for (const line of promptLines) {
    const trimmed = line.trim();
    if (trimmed.length > 0) {
      description = trimmed;
      break;
    }
  }

  return {
    type: 'codex_agent',
    agentBlockId: block.agentBlockId,
    callId: block.callId,
    status: block.status,
    senderThreadId: block.senderThreadId,
    receiverThreadIds: block.receiverThreadIds,
    prompt: block.prompt,
    description:
      taskTitle && taskTitle !== displayName ? taskTitle : description,
    displayName,
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    agentsStates: block.agentsStates,
    subBlocks,
    ...(usage ? { usage } : {}),
  };
}

function isTransientCodexSpawnStart(block: CodexAgentCallBlock): boolean {
  return (
    block.status === 'inProgress' &&
    block.receiverThreadIds.length === 0 &&
    Object.keys(block.agentsStates).length === 0
  );
}

function isClaudeAgentTool(toolName: string): boolean {
  return toolName === 'Task' || toolName === 'Agent';
}

function toDisplayToolResult(
  message: ChatMessage,
  block: Extract<ChatBlock, { type: 'tool_result' }>,
): ToolResult {
  const hasArtifactReference =
    block.fullOutputRef !== undefined || block.visualRef !== undefined;
  const interruption = settledToolInterruption(message, block);
  return {
    output: block.output,
    ...(hasArtifactReference
      ? { messageId: message.id, toolUseId: block.toolUseId }
      : {}),
    ...(block.fullOutputRef
      ? {
          fullOutputRef: block.fullOutputRef,
          outputTruncated: true as const,
        }
      : {}),
    ...(block.visualRef ? { visualRef: block.visualRef } : {}),
    isError: block.isError,
    ...(interruption ? { interruption } : {}),
    authFailure: block.authFailure,
    authFailures: block.authFailures,
  };
}

type AgentDisplayBlock = Extract<DisplayBlock, { type: 'agent' }>;
type ToolUseDisplayBlock = Extract<DisplayBlock, { type: 'tool_use' }>;

type FoldNode =
  | {
      readonly kind: 'agent';
      readonly block: AgentDisplayBlock;
      readonly message: number;
      readonly ids: readonly string[];
    }
  | {
      readonly kind: 'read';
      readonly block: ToolUseDisplayBlock;
      readonly message: number;
      readonly taskId: string | undefined;
      readonly finished: ToolResult | undefined;
    }
  | {
      readonly kind: 'revisit';
      readonly start: number;
      readonly end: number;
    };

type FoldEffect = ToolResult | boolean | undefined;

type UsageRead = readonly [string, AgentUsage | undefined];

interface MergedTurn {
  readonly key: string;
  readonly messages: readonly ChatMessage[];
  readonly usage: readonly UsageRead[];
  readonly fresh: readonly DisplayMessage[];
  readonly foldNodes: readonly FoldNode[];
  readonly applied: readonly FoldEffect[];
  readonly output: readonly DisplayMessage[];
}

export interface DisplayMergeCache {
  readonly turns: readonly MergedTurn[];
  readonly split: SplitCheckpoint;
  readonly tailReads: readonly string[];
  readonly agentUsage: Record<string, AgentUsage> | undefined;
  readonly output: DisplayMessage[];
}

interface SplitCheckpoint {
  readonly messages: readonly ChatMessage[];
  readonly index: number;
  readonly turns: readonly (readonly ChatMessage[])[];
  readonly owners: ReadonlyMap<string, number>;
  readonly readOrder: ReadonlyMap<string, number>;
}

interface RootTurnSplit {
  readonly turns: readonly (readonly ChatMessage[])[];
  readonly readOrder: (toolUseId: string) => number | undefined;
  readonly checkpoint: SplitCheckpoint;
  readonly tailReads: readonly string[];
}

function rowParent(message: ChatMessage): string | undefined {
  return message.parentBlockId ?? message.parentToolUseId;
}

function lastRootTurnStart(messages: readonly ChatMessage[]): number {
  for (let index = messages.length - 1; index > 0; index -= 1) {
    const message = messages[index];
    if (!rowParent(message) && isUserTurnBoundary(message)) return index;
  }
  return 0;
}

function hasSettledPrefix(
  checkpoint: SplitCheckpoint,
  messages: readonly ChatMessage[],
): boolean {
  if (messages.length < checkpoint.index) return false;
  for (let index = 0; index < checkpoint.index; index += 1) {
    const row = messages[index];
    const before = checkpoint.messages[index];
    if (row !== before && !structurallyEqual(before, row)) return false;
  }
  return true;
}

function splitRootTurns(
  messages: readonly ChatMessage[],
  previous: SplitCheckpoint | undefined,
  keepCheckpoint = true,
): RootTurnSplit {
  const lastStart = keepCheckpoint ? lastRootTurnStart(messages) : -1;
  const resume =
    previous !== undefined &&
    previous.index === lastStart &&
    hasSettledPrefix(previous, messages)
      ? previous
      : undefined;
  const start = resume?.index ?? 0;
  const turns: (readonly ChatMessage[])[] = resume ? [...resume.turns] : [];
  const writable: (ChatMessage[] | undefined)[] = [];
  const owners = new Map<string, number>();
  const ownerOf = (id: string): number | undefined =>
    owners.get(id) ?? resume?.owners.get(id);
  const readOrder = new Map<string, number>();
  const tailReads: string[] = [];
  let readCount = resume?.readOrder.size ?? 0;
  let checkpoint: SplitCheckpoint | undefined = resume;
  let current = -1;
  for (let index = start; index < messages.length; index += 1) {
    const message = messages[index];
    if (index === lastStart && !checkpoint) {
      checkpoint = {
        messages: messages.slice(0, index),
        index,
        turns: turns.map((rows) => [...rows]),
        owners: new Map(owners),
        readOrder: new Map(readOrder),
      };
    }
    const parent = rowParent(message);
    if (!parent && isUserTurnBoundary(message)) current = -1;
    const owner = parent ? ownerOf(parent) : undefined;
    let turn = owner ?? current;
    if (turn === -1) {
      turn = turns.length;
      current = turn;
      const rows: ChatMessage[] = [];
      turns.push(rows);
      writable[turn] = rows;
    }
    let rows = writable[turn];
    if (!rows) {
      rows = [...turns[turn]];
      turns[turn] = rows;
      writable[turn] = rows;
    }
    rows.push(message);
    for (const block of message.blocks) {
      if (block.type === 'tool_use') {
        owners.set(block.toolUseId, turn);
        if (keepCheckpoint && block.toolName === 'TaskOutput') {
          if (index >= lastStart) tailReads.push(block.toolUseId);
          const known =
            readOrder.has(block.toolUseId) ||
            resume?.readOrder.has(block.toolUseId) === true;
          readOrder.set(block.toolUseId, readCount);
          if (!known) readCount += 1;
        }
      } else if (
        block.type === 'codex_agent_call' ||
        block.type === 'delegated_agent_call'
      ) {
        owners.set(block.agentBlockId, turn);
      }
    }
  }
  return {
    turns,
    readOrder: (id) => readOrder.get(id) ?? resume?.readOrder.get(id),
    checkpoint: checkpoint ?? {
      messages: [],
      index: 0,
      turns: [],
      owners: new Map(),
      readOrder: new Map(),
    },
    tailReads,
  };
}

function collectFoldNodes(messages: readonly DisplayMessage[]): FoldNode[] {
  const nodes: FoldNode[] = [];
  const below = new Map<DisplayBlock, { start: number; end: number }>();
  let message = 0;
  const visit = (blocks: readonly DisplayBlock[]): void => {
    for (const block of blocks) {
      if (block.type === 'agent') {
        const taskId = claudeLaunchedAgentId(block.result?.output ?? '');
        nodes.push({
          kind: 'agent',
          block,
          message,
          ids: taskId ? [block.toolUseId, taskId] : [block.toolUseId],
        });
      } else if (block.type === 'tool_use' && block.toolName === 'TaskOutput') {
        const result = block.result;
        nodes.push({
          kind: 'read',
          block,
          message,
          taskId: getJsonStringField(block.input, 'task_id'),
          finished:
            result && !isPendingTaskOutput(result.output) ? result : undefined,
        });
      }
      if (!('subBlocks' in block) || block.subBlocks.length === 0) continue;
      const range = below.get(block);
      if (range) {
        if (range.end > range.start)
          nodes.push({ kind: 'revisit', start: range.start, end: range.end });
        continue;
      }
      const first = { start: nodes.length, end: nodes.length };
      below.set(block, first);
      visit(block.subBlocks);
      first.end = nodes.length;
    }
  };
  messages.forEach((row, index) => {
    message = index;
    visit(row.blocks);
  });
  return nodes;
}

function resolveTaskOutputFolds(
  turns: readonly (readonly FoldNode[])[],
  readOrder: (toolUseId: string) => number | undefined,
): (readonly FoldEffect[])[] {
  const firstAgentByTaskId = new Map<string, AgentDisplayBlock>();
  const queried = new Set<string>();
  for (const nodes of turns) {
    for (const node of nodes) {
      if (node.kind === 'agent') {
        for (const id of node.ids) {
          if (!firstAgentByTaskId.has(id))
            firstAgentByTaskId.set(id, node.block);
        }
      } else if (node.kind === 'read' && node.taskId) {
        queried.add(node.taskId);
      }
    }
  }
  const agentsByTaskId = new Map<string, AgentDisplayBlock>();
  const newestRead = new Map<
    AgentDisplayBlock,
    { readonly order: number; readonly result: ToolResult }
  >();
  const effects: FoldEffect[][] = turns.map((nodes) => {
    if (nodes.length === 0) return [];
    let revisits:
      | Map<string, ReadonlyMap<string, AgentDisplayBlock>>
      | undefined;
    const revisitEffect = (
      start: number,
      end: number,
    ): ReadonlyMap<string, AgentDisplayBlock> => {
      revisits ??= new Map();
      const key = `${String(start)}:${String(end)}`;
      const known = revisits.get(key);
      if (known) return known;
      const latest = new Map<string, AgentDisplayBlock>();
      for (let index = start; index < end; index += 1) {
        const node = nodes[index];
        if (node.kind === 'agent') {
          for (const id of node.ids)
            if (queried.has(id)) latest.set(id, node.block);
        } else if (node.kind === 'revisit') {
          for (const [id, agent] of revisitEffect(node.start, node.end))
            latest.set(id, agent);
        }
      }
      revisits.set(key, latest);
      return latest;
    };
    return nodes.map((node): FoldEffect => {
      if (node.kind === 'agent') {
        for (const id of node.ids) agentsByTaskId.set(id, node.block);
        return undefined;
      }
      if (node.kind === 'revisit') {
        for (const [id, agent] of revisitEffect(node.start, node.end))
          agentsByTaskId.set(id, agent);
        return false;
      }
      const agent = node.taskId
        ? (agentsByTaskId.get(node.taskId) ??
          firstAgentByTaskId.get(node.taskId))
        : undefined;
      if (!agent) return false;
      const order = readOrder(node.block.toolUseId) ?? -1;
      if (node.finished && order >= (newestRead.get(agent)?.order ?? -1))
        newestRead.set(agent, { order, result: node.finished });
      return true;
    });
  });
  turns.forEach((nodes, turn) => {
    nodes.forEach((node, index) => {
      if (node.kind === 'agent')
        effects[turn][index] = newestRead.get(node.block)?.result;
    });
  });
  return effects;
}

function sameFoldEffect(left: FoldEffect, right: FoldEffect): boolean {
  if (left === right) return true;
  if (typeof left !== 'object' || typeof right !== 'object') return false;
  return structurallyEqual(left, right);
}

function applyTaskOutputFolds(
  messages: readonly DisplayMessage[],
  nodes: readonly FoldNode[],
  effects: readonly FoldEffect[],
): readonly DisplayMessage[] {
  const removed = new Set<DisplayBlock>();
  const reads = new Map<AgentDisplayBlock, ToolResult>();
  const touched = new Set<number>();
  let shared = false;
  nodes.forEach((node, index) => {
    if (node.kind === 'revisit') shared = true;
    const effect = effects[index];
    if (node.kind === 'read' && effect === true) {
      removed.add(node.block);
      touched.add(node.message);
    }
    if (node.kind === 'agent' && typeof effect === 'object') {
      reads.set(node.block, effect);
      touched.add(node.message);
    }
  });
  if (touched.size === 0) return messages;
  const rewrites = (index: number): boolean => shared || touched.has(index);
  const foldedLists = new Map<DisplayBlock[], DisplayBlock[]>();
  const foldBlocks = (blocks: DisplayBlock[]): DisplayBlock[] => {
    const known = foldedLists.get(blocks);
    if (known) return known;
    const result = foldList(blocks);
    foldedLists.set(blocks, result);
    return result;
  };
  const foldList = (blocks: DisplayBlock[]): DisplayBlock[] => {
    let changed = false;
    const next: DisplayBlock[] = [];
    for (const block of blocks) {
      if (removed.has(block)) {
        changed = true;
        continue;
      }
      const folded = foldBlock(block);
      if (folded !== block) changed = true;
      next.push(folded);
    }
    return changed ? next : blocks;
  };
  const foldBlock = (block: DisplayBlock): DisplayBlock => {
    if (block.type === 'agent') {
      const subBlocks = foldBlocks(block.subBlocks);
      const folded =
        subBlocks === block.subBlocks ? block : { ...block, subBlocks };
      const read = reads.get(block);
      return read ? { ...folded, taskOutputResult: read } : folded;
    }
    if (block.type === 'codex_agent' || block.type === 'delegated_agent_call') {
      const subBlocks = foldBlocks(block.subBlocks);
      return subBlocks === block.subBlocks ? block : { ...block, subBlocks };
    }
    return block;
  };
  return messages.map((message, index) => {
    if (!rewrites(index)) return message;
    const blocks = foldBlocks(message.blocks);
    return blocks === message.blocks ? message : { ...message, blocks };
  });
}

function sameTurnRows(
  previous: readonly ChatMessage[],
  next: readonly ChatMessage[],
): boolean {
  if (previous === next) return true;
  if (previous.length !== next.length) return false;
  for (let index = 0; index < next.length; index += 1) {
    const row = next[index];
    const before = previous[index];
    if (row !== before && !structurallyEqual(before, row)) return false;
  }
  return true;
}

function sameUsageReads(
  reads: readonly UsageRead[],
  agentUsage: Record<string, AgentUsage> | undefined,
): boolean {
  return reads.every(([id, value]) => {
    const current = agentUsage?.[id];
    return current === value || structurallyEqual(current, value);
  });
}

export function mergeToolResults(
  messages: ChatMessage[],
  agentUsage?: Record<string, AgentUsage>,
  previous?: DisplayMessage[],
): DisplayMessage[] {
  const { turns } = splitRootTurns(messages, undefined, false);
  const usageOf = (id: string): AgentUsage | undefined => agentUsage?.[id];
  const merged = turns.flatMap((turn) =>
    mergeToolResultsFresh(supersedeToolInterruptions(turn), usageOf),
  );
  foldTaskOutputReads(merged, messages);
  const visible = merged.filter((message) => message.blocks.length > 0);
  return previous ? shareDisplayMessages(previous, visible) : visible;
}

function foldTaskOutputReads(
  merged: DisplayMessage[],
  messages: readonly ChatMessage[],
): void {
  const order = new Map<string, number>();
  for (const message of messages) {
    for (const block of message.blocks) {
      if (block.type === 'tool_use' && block.toolName === 'TaskOutput')
        order.set(block.toolUseId, order.size);
    }
  }
  const indexAgent = (
    index: Map<string, AgentDisplayBlock>,
    block: AgentDisplayBlock,
    keepFirst: boolean,
  ): void => {
    const taskId = claudeLaunchedAgentId(block.result?.output ?? '');
    for (const id of taskId ? [block.toolUseId, taskId] : [block.toolUseId]) {
      if (!keepFirst || !index.has(id)) index.set(id, block);
    }
  };
  const firstAgentByTaskId = new Map<string, AgentDisplayBlock>();
  const indexAll = (blocks: readonly DisplayBlock[]): void => {
    for (const block of blocks) {
      if (block.type === 'agent') indexAgent(firstAgentByTaskId, block, true);
      if ('subBlocks' in block) indexAll(block.subBlocks);
    }
  };
  for (const message of merged) indexAll(message.blocks);
  const agentsByTaskId = new Map<string, AgentDisplayBlock>();
  const newestRead = new Map<
    AgentDisplayBlock,
    { readonly order: number; readonly result: ToolResult }
  >();
  const fold = (blocks: DisplayBlock[]): DisplayBlock[] =>
    blocks.filter((block) => {
      if (block.type === 'agent') {
        indexAgent(agentsByTaskId, block, false);
      } else if (block.type === 'tool_use' && block.toolName === 'TaskOutput') {
        const taskId = getJsonStringField(block.input, 'task_id');
        const agent = taskId
          ? (agentsByTaskId.get(taskId) ?? firstAgentByTaskId.get(taskId))
          : undefined;
        if (agent) {
          const result = block.result;
          const readOrder = order.get(block.toolUseId) ?? -1;
          if (
            result &&
            !isPendingTaskOutput(result.output) &&
            readOrder >= (newestRead.get(agent)?.order ?? -1)
          )
            newestRead.set(agent, { order: readOrder, result });
          return false;
        }
      }
      if ('subBlocks' in block) block.subBlocks = fold(block.subBlocks);
      return true;
    });
  for (const message of merged) message.blocks = fold(message.blocks);
  newestRead.forEach((read, agent) => {
    agent.taskOutputResult = read.result;
  });
}

export function mergeToolResultsIncremental(
  messages: ChatMessage[],
  agentUsage?: Record<string, AgentUsage>,
  previous?: DisplayMergeCache,
): DisplayMergeCache {
  const split = splitRootTurns(messages, previous?.split);
  const usageChanged = previous?.agentUsage !== agentUsage;
  const previousTurns = previous?.turns ?? [];
  const findPrevious = previousTurnLookup(previousTurns);
  const keyOf = turnKeys(split.turns);
  const bases = split.turns.map((rows, index) => {
    const positional = previousTurns[index];
    const key = positional?.messages === rows ? positional.key : keyOf(index);
    const cached = positional?.key === key ? positional : findPrevious(key);
    if (
      cached &&
      sameTurnRows(cached.messages, rows) &&
      (!usageChanged || sameUsageReads(cached.usage, agentUsage))
    )
      return { cached, merged: cached };
    const usage: UsageRead[] = [];
    const fresh = mergeToolResultsFresh(
      supersedeToolInterruptions(rows),
      (id) => {
        const value = agentUsage?.[id];
        usage.push([id, value]);
        return value;
      },
    );
    return {
      cached,
      merged: {
        key,
        messages: rows,
        usage,
        fresh,
        foldNodes: collectFoldNodes(fresh),
      },
    };
  });
  const carried =
    previous !== undefined &&
    split.checkpoint === previous.split &&
    sameStrings(split.tailReads, previous.tailReads)
      ? carriedFoldEffects(
          previousTurns,
          bases.map((base) => base.merged.foldNodes),
        )
      : undefined;
  const effects = carried
    ? undefined
    : resolveTaskOutputFolds(
        bases.map((base) => base.merged.foldNodes),
        split.readOrder,
      );
  const previousMessage = previousMessageLookup(
    previousTurns,
    new Set(
      bases.flatMap((base) =>
        base.cached === base.merged ? [base.cached] : [],
      ),
    ),
  );
  const turns: MergedTurn[] = [];
  let sharedPrefix = previous !== undefined;
  let prefixLength = 0;
  let output: DisplayMessage[] = [];
  bases.forEach(({ cached, merged }, index) => {
    const applied = effects?.[index] ?? carried?.[index] ?? [];
    let turn: MergedTurn;
    if (
      cached === merged &&
      (applied === cached.applied ||
        (applied.length === cached.applied.length &&
          applied.every((effect, node) =>
            sameFoldEffect(cached.applied[node], effect),
          )))
    ) {
      turn = cached;
    } else {
      const visible = applyTaskOutputFolds(
        merged.fresh,
        merged.foldNodes,
        applied,
      ).filter((message) => message.blocks.length > 0);
      const turnPrevious = cached
        ? displayMessagesById(cached.output)
        : undefined;
      turn = {
        ...merged,
        applied,
        output: visible.map((message): DisplayMessage => {
          const candidate =
            turnPrevious?.get(message.id) ?? previousMessage(message.id);
          return candidate ? shareDisplayMessage(candidate, message) : message;
        }),
      };
    }
    turns.push(turn);
    if (sharedPrefix && turn === previousTurns[index]) {
      prefixLength += turn.output.length;
      return;
    }
    if (sharedPrefix) {
      sharedPrefix = false;
      output = previous ? previous.output.slice(0, prefixLength) : [];
    }
    for (const message of turn.output) output.push(message);
  });
  if (sharedPrefix && previous)
    output =
      prefixLength === previous.output.length
        ? previous.output
        : previous.output.slice(0, prefixLength);
  return {
    turns,
    split: split.checkpoint,
    tailReads: split.tailReads,
    agentUsage,
    output,
  };
}

function turnKeys(
  turns: readonly (readonly ChatMessage[])[],
): (index: number) => string {
  const firstId = (index: number): string => turns[index][0]?.id ?? '';
  const numbered = (id: string, count: number): string =>
    count === 0 ? id : `${id}\u0000${String(count)}`;
  let lookups = 0;
  let keys: string[] | undefined;
  return (index) => {
    lookups += 1;
    if (!keys && lookups > 1) {
      const counts = new Map<string, number>();
      keys = turns.map((_rows, turn) => {
        const id = firstId(turn);
        const count = counts.get(id) ?? 0;
        counts.set(id, count + 1);
        return numbered(id, count);
      });
    }
    if (keys) return keys[index];
    const id = firstId(index);
    let count = 0;
    for (let earlier = 0; earlier < index; earlier += 1) {
      if (firstId(earlier) === id) count += 1;
    }
    return numbered(id, count);
  };
}

function previousTurnLookup(
  turns: readonly MergedTurn[],
): (key: string) => MergedTurn | undefined {
  let byKey: Map<string, MergedTurn> | undefined;
  return (key) => {
    if (!byKey) {
      byKey = new Map();
      for (const turn of turns) byKey.set(turn.key, turn);
    }
    return byKey.get(key);
  };
}

function sameStrings(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

function sameFoldNode(left: FoldNode, right: FoldNode): boolean {
  if (left === right) return true;
  if (left.kind === 'agent' && right.kind === 'agent')
    return sameStrings(left.ids, right.ids);
  if (left.kind === 'revisit' && right.kind === 'revisit')
    return left.start === right.start && left.end === right.end;
  if (left.kind === 'read' && right.kind === 'read')
    return (
      left.block.toolUseId === right.block.toolUseId &&
      left.taskId === right.taskId &&
      sameFoldEffect(left.finished, right.finished)
    );
  return false;
}

function sameNumbers(
  left: readonly number[],
  right: readonly number[],
): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

const foldNodeAliasCache = new WeakMap<readonly FoldNode[], number[]>();

function foldNodeAliases(nodes: readonly FoldNode[]): number[] {
  const cached = foldNodeAliasCache.get(nodes);
  if (cached) return cached;
  const firstIndex = new Map<DisplayBlock, number>();
  const aliases = nodes.map((node, index) => {
    if (node.kind === 'revisit') return -1;
    const first = firstIndex.get(node.block);
    if (first !== undefined) return first;
    firstIndex.set(node.block, index);
    return index;
  });
  foldNodeAliasCache.set(nodes, aliases);
  return aliases;
}

function carriedFoldEffects(
  previous: readonly MergedTurn[],
  next: readonly (readonly FoldNode[])[],
): (readonly FoldEffect[])[] | undefined {
  const carried: (readonly FoldEffect[])[] = next.map(() => []);
  let left = 0;
  let right = 0;
  for (;;) {
    while (left < previous.length && previous[left].foldNodes.length === 0)
      left += 1;
    while (right < next.length && next[right].length === 0) right += 1;
    if (left === previous.length || right === next.length)
      return left === previous.length && right === next.length
        ? carried
        : undefined;
    const before = previous[left].foldNodes;
    const after = next[right];
    if (
      before !== after &&
      (before.length !== after.length ||
        !after.every((node, index) => sameFoldNode(before[index], node)) ||
        !sameNumbers(foldNodeAliases(before), foldNodeAliases(after)))
    )
      return undefined;
    carried[right] = previous[left].applied;
    left += 1;
    right += 1;
  }
}

const messagesByIdCache = new WeakMap<
  readonly DisplayMessage[],
  ReadonlyMap<string, DisplayMessage>
>();

function displayMessagesById(
  messages: readonly DisplayMessage[],
): ReadonlyMap<string, DisplayMessage> {
  const cached = messagesByIdCache.get(messages);
  if (cached) return cached;
  const byId = new Map<string, DisplayMessage>();
  for (const message of messages) byId.set(message.id, message);
  messagesByIdCache.set(messages, byId);
  return byId;
}

function previousMessageLookup(
  turns: readonly MergedTurn[],
  kept: ReadonlySet<MergedTurn>,
): (id: string) => DisplayMessage | undefined {
  let byId: Map<string, DisplayMessage> | undefined;
  return (id) => {
    if (!byId) {
      byId = new Map();
      for (const turn of turns) {
        if (kept.has(turn)) continue;
        for (const message of turn.output) byId.set(message.id, message);
      }
    }
    return byId.get(id);
  };
}

function mergeToolResultsFresh(
  messages: readonly ChatMessage[],
  usageOf: (id: string) => AgentUsage | undefined,
): DisplayMessage[] {
  const mainMessages: ChatMessage[] = [];
  const subagentMsgsByParent = new Map<string, ChatMessage[]>();

  for (const msg of messages) {
    const parentKey = msg.parentBlockId ?? msg.parentToolUseId;
    if (parentKey) {
      const arr = subagentMsgsByParent.get(parentKey);
      if (arr) {
        arr.push(msg);
      } else {
        subagentMsgsByParent.set(parentKey, [msg]);
      }
    } else {
      mainMessages.push(msg);
    }
  }

  const resultMap = new Map<string, ToolResult>();
  for (const msg of mainMessages) {
    for (const block of msg.blocks) {
      if (block.type === 'tool_result' && block.toolUseId) {
        resultMap.set(block.toolUseId, toDisplayToolResult(msg, block));
      }
    }
  }

  const recipientByAgentId = new Map<string, string>();
  for (const msg of mainMessages) {
    for (const block of msg.blocks) {
      if (
        block.type === 'tool_use' &&
        (block.toolName === 'Task' || block.toolName === 'Agent')
      ) {
        let recipientName = '';
        const parsed = parseJsonObject(block.input);
        if (parsed) {
          recipientName = getObjectStringField(parsed, 'description') ?? '';
          recipientName ||= getObjectStringField(parsed, 'subagent_type') ?? '';
        }
        if (recipientName) {
          recipientByAgentId.set(block.toolUseId, recipientName);
        }
        const taskResult = resultMap.get(block.toolUseId);
        const agentId = taskResult
          ? claudeLaunchedAgentId(taskResult.output)
          : undefined;
        if (agentId && recipientName) {
          recipientByAgentId.set(agentId, recipientName);
        }
      }
    }
  }

  const subBlocksByParent = new Map<string, DisplayBlock[]>();
  const visitingParents = new Set<string>();
  const buildSubBlocks = (parentId: string): DisplayBlock[] => {
    const cached = subBlocksByParent.get(parentId);
    if (cached) return cached;
    if (visitingParents.has(parentId)) return [];
    visitingParents.add(parentId);
    const subMsgs = subagentMsgsByParent.get(parentId) ?? [];
    const subResultMap = new Map<string, ToolResult>();
    const threadResultMap = new Map<string, ToolResult>();
    const threadResultKey = (threadId: string, toolUseId: string): string =>
      `${threadId}\u0000${toolUseId}`;
    for (const msg of subMsgs) {
      for (const block of msg.blocks) {
        if (block.type === 'tool_result' && block.toolUseId) {
          const result = toDisplayToolResult(msg, block);
          subResultMap.set(block.toolUseId, result);
          if (msg.codexThreadId)
            threadResultMap.set(
              threadResultKey(msg.codexThreadId, block.toolUseId),
              result,
            );
        }
      }
    }
    const subResultFor = (
      msg: ChatMessage,
      toolUseId: string,
    ): ToolResult | undefined =>
      msg.codexThreadId
        ? threadResultMap.get(threadResultKey(msg.codexThreadId, toolUseId))
        : subResultMap.get(toolUseId);
    const merged: DisplayBlock[] = [];
    for (const msg of subMsgs) {
      for (const block of msg.blocks) {
        if (block.type === 'tool_result') continue;
        if (isEmptyThinkingBlock(block)) continue;
        if (block.type === 'tool_use' && isClaudeAgentTool(block.toolName)) {
          merged.push(
            parseAgentBlock(
              block,
              subResultFor(msg, block.toolUseId),
              buildSubBlocks(block.toolUseId),
              usageOf(block.toolUseId),
            ),
          );
          continue;
        }
        if (block.type === 'delegated_agent_call') {
          merged.push({
            ...block,
            subBlocks: buildSubBlocks(block.agentBlockId),
          });
          continue;
        }
        if (block.type === 'codex_agent_call') {
          if (isTransientCodexSpawnStart(block)) {
            continue;
          }
          merged.push(
            parseCodexAgentBlock(
              block,
              buildSubBlocks(block.agentBlockId),
              usageOf(block.agentBlockId),
            ),
          );
          continue;
        }
        if (block.type === 'tool_use') {
          if (block.toolName === 'SendMessage') {
            merged.push(
              decorateSendMessageBlock(
                block,
                subResultFor(msg, block.toolUseId),
                recipientByAgentId,
              ),
            );
          } else {
            merged.push({
              ...normalizeCommandReadToolBlock(block),
              result: subResultFor(msg, block.toolUseId),
            });
          }
        } else {
          merged.push({
            ...block,
            ...(msg.role === 'system' ? { isSystemMessage: true } : {}),
          });
        }
      }
    }
    visitingParents.delete(parentId);
    subBlocksByParent.set(parentId, merged);
    return merged;
  };
  subagentMsgsByParent.forEach((_messages, parentId) => {
    buildSubBlocks(parentId);
  });

  const managedCalls = new Set(
    mainMessages.flatMap((message) =>
      message.blocks.flatMap((block) =>
        block.type === 'delegated_agent_call' ? [block.parentToolCallId] : [],
      ),
    ),
  );
  const out: DisplayMessage[] = [];
  for (const msg of mainMessages) {
    const displayBlocks: DisplayBlock[] = [];
    for (const block of msg.blocks) {
      if (block.type === 'tool_result') continue;
      if (isEmptyThinkingBlock(block)) continue;
      if (block.type === 'tool_use' && block.toolName === 'EnterPlanMode')
        continue;
      if (block.type === 'tool_use' && managedCalls.has(block.toolUseId))
        continue;
      if (block.type === 'delegated_agent_call') {
        displayBlocks.push({
          ...block,
          subBlocks: subBlocksByParent.get(block.agentBlockId) ?? [],
        });
        continue;
      }
      if (block.type === 'codex_agent_call') {
        if (isTransientCodexSpawnStart(block)) {
          continue;
        }
        displayBlocks.push(
          parseCodexAgentBlock(
            block,
            subBlocksByParent.get(block.agentBlockId) ?? [],
            usageOf(block.agentBlockId),
          ),
        );
        continue;
      }
      if (block.type === 'tool_use') {
        if (block.toolName === 'Workflow') {
          displayBlocks.push(
            parseWorkflowBlock(block, resultMap.get(block.toolUseId)),
          );
          continue;
        }

        if (block.toolName === 'Task' || block.toolName === 'Agent') {
          displayBlocks.push(
            parseAgentBlock(
              block,
              resultMap.get(block.toolUseId),
              subBlocksByParent.get(block.toolUseId) ?? [],
              usageOf(block.toolUseId),
            ),
          );
        } else if (block.toolName === 'SendMessage') {
          displayBlocks.push(
            decorateSendMessageBlock(
              block,
              resultMap.get(block.toolUseId),
              recipientByAgentId,
            ),
          );
        } else {
          displayBlocks.push({
            ...normalizeCommandReadToolBlock(block),
            result: resultMap.get(block.toolUseId),
          });
        }
      } else {
        displayBlocks.push(block);
      }
    }
    if (displayBlocks.length > 0) {
      const agentSent =
        msg.role === 'user' && 'agentSent' in msg
          ? (parseAgentSentInfo(msg.agentSent) ?? undefined)
          : undefined;
      out.push({
        id: msg.id,
        role: msg.role,
        blocks: displayBlocks,
        timestamp: msg.timestamp,
        ...(msg.attachmentPaths?.length
          ? { attachmentPaths: msg.attachmentPaths }
          : {}),
        ...(msg.inputMode ? { inputMode: msg.inputMode } : {}),
        ...(msg.autoResume ? { autoResume: msg.autoResume } : {}),
        ...(msg.watcherFired ? { watcherFired: msg.watcherFired } : {}),
        ...(agentSent !== undefined ? { agentSent } : {}),
        ...(msg.userMessageSource
          ? { userMessageSource: msg.userMessageSource }
          : {}),
        ...(msg.cancelled === true ? { cancelled: true } : {}),
        ...(msg.silent === true
          ? {
              silent: true,
              ...(msg.silentInput ? { silentInput: msg.silentInput } : {}),
            }
          : {}),
      });
    }
  }
  return out;
}

const MAX_STRUCTURAL_SHARING_DEPTH = 64;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function structurallyEqual(left: unknown, right: unknown, depth = 0): boolean {
  if (Object.is(left, right)) return true;
  if (depth >= MAX_STRUCTURAL_SHARING_DEPTH) return false;
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (!structurallyEqual(left[index], right[index], depth + 1)) {
        return false;
      }
    }
    return true;
  }
  if (!isPlainRecord(left) || !isPlainRecord(right)) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (let index = 0; index < leftKeys.length; index += 1) {
    const key = leftKeys[index];
    if (key !== rightKeys[index]) return false;
    if (!structurallyEqual(left[key], right[key], depth + 1)) return false;
  }
  return true;
}

function shareDisplayBlock(
  previous: DisplayBlock,
  next: DisplayBlock,
): DisplayBlock {
  if (structurallyEqual(previous, next)) return previous;
  if (next.type === 'agent' && previous.type === 'agent') {
    const subBlocks = shareDisplayBlocks(previous.subBlocks, next.subBlocks);
    return subBlocks === next.subBlocks ? next : { ...next, subBlocks };
  }
  if (next.type === 'codex_agent' && previous.type === 'codex_agent') {
    const subBlocks = shareDisplayBlocks(previous.subBlocks, next.subBlocks);
    return subBlocks === next.subBlocks ? next : { ...next, subBlocks };
  }
  if (
    next.type === 'delegated_agent_call' &&
    previous.type === 'delegated_agent_call'
  ) {
    const subBlocks = shareDisplayBlocks(previous.subBlocks, next.subBlocks);
    return subBlocks === next.subBlocks ? next : { ...next, subBlocks };
  }
  return next;
}

function shareDisplayBlocks(
  previous: DisplayBlock[],
  next: DisplayBlock[],
): DisplayBlock[] {
  if (previous === next) return previous;
  let allPrevious = previous.length === next.length;
  let anyShared = false;
  const shared = next.map((block, index): DisplayBlock => {
    const candidate = previous[index];
    const resolved =
      candidate !== undefined && candidate.type === block.type
        ? shareDisplayBlock(candidate, block)
        : block;
    if (resolved !== candidate) allPrevious = false;
    if (resolved !== block) anyShared = true;
    return resolved;
  });
  if (allPrevious) return previous;
  return anyShared ? shared : next;
}

function shareDisplayMessage(
  previous: DisplayMessage,
  next: DisplayMessage,
): DisplayMessage {
  if (previous === next) return previous;
  const blocks = shareDisplayBlocks(previous.blocks, next.blocks);
  if (blocks === previous.blocks) {
    const previousKeys = Object.keys(previous);
    const nextKeys = Object.keys(next);
    const restEqual =
      previousKeys.length === nextKeys.length &&
      previousKeys.every(
        (key, index) =>
          key === nextKeys[index] &&
          (key === 'blocks' ||
            structurallyEqual(
              Reflect.get(previous, key),
              Reflect.get(next, key),
            )),
      );
    if (restEqual) return previous;
  }
  return blocks === next.blocks ? next : { ...next, blocks };
}

export function shareDisplayMessages(
  previous: DisplayMessage[],
  next: DisplayMessage[],
): DisplayMessage[] {
  if (previous === next || previous.length === 0) return next;
  const previousById = new Map<string, DisplayMessage>();
  for (const message of previous) previousById.set(message.id, message);
  return next.map((message): DisplayMessage => {
    const candidate = previousById.get(message.id);
    return candidate ? shareDisplayMessage(candidate, message) : message;
  });
}

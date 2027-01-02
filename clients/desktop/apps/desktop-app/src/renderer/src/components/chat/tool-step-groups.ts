import {
  canGroupStepMessage,
  describeCleanRun,
  getToolFamilyFromName,
  groupCleanSteps,
  stepKindOfToolCall,
  type CleanRunStep,
  type CleanUnitRole,
  type StepKind,
  type ToolDisplayScope,
  toolCallResultFrom,
} from '@canopy/ui-shared/components';
import {
  classifyTurnStepOutcome,
  type TurnOutcomeEvidence,
} from '@canopy/protocol/remote-control/shell';
import { codexAgentState } from './agent-block-state';
import type { TurnSummaryCounts } from '@canopy/desktop-shared/lib/turn-utils';
import {
  isAskUserQuestionToolName,
  SHOW_VISUAL_TOOL_ALIASES,
} from '@/lib/canopy-tool-aliases';
import { parseAnsweredQuestions } from './answered-questions';
import { readToolAuthRecoveryFailures } from './tool-auth-recovery';
import type { DisplayBlock, DisplayMessage } from './types';
import { rendersNothing } from './work-card-stack';

type ToolUseBlock = Extract<DisplayBlock, { type: 'tool_use' }>;
type ThinkingBlock = Extract<DisplayBlock, { type: 'thinking' }>;
export type ToolStepBlock = ToolUseBlock | ThinkingBlock;
export type KeepsOwnRow = (block: ToolUseBlock) => boolean;

const STANDALONE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'ExitPlanMode',
  'EnterPlanMode',
  'Skill',
]);

export interface StepPiece {
  source: DisplayMessage;
  key: string;
  endsSource: boolean;
  blockOffset: number;
}

const stepPieces = new WeakMap<DisplayMessage, StepPiece>();

export function stepPieceOf(message: DisplayMessage): StepPiece {
  return (
    stepPieces.get(message) ?? {
      source: message,
      key: message.id,
      endsSource: true,
      blockOffset: 0,
    }
  );
}

function isThinkingStep(block: DisplayBlock): block is ThinkingBlock {
  return block.type === 'thinking' && block.text.trim().length > 0;
}

function stepsOf(messages: readonly DisplayMessage[]): DisplayBlock[] {
  return messages.flatMap((message) =>
    message.blocks.filter(
      (block) =>
        block.type === 'tool_use' ||
        isThinkingStep(block) ||
        block.type === 'agent' ||
        block.type === 'codex_agent' ||
        block.type === 'workflow',
    ),
  );
}

export function cleanBlockRole(
  block: DisplayBlock,
  keepsOwnRow?: KeepsOwnRow,
): CleanUnitRole {
  if (block.isSystemMessage === true) return 'break';
  switch (block.type) {
    case 'thinking':
      return block.text.trim() === '' ? 'silent' : 'step';
    case 'text':
      if (block.asyncQuestionAnswer) return 'break';
      if (block.asyncQuestion) return 'step';
      return block.text.trim() === '' ? 'silent' : 'break';
    case 'file_references':
    case 'mcp_activation':
      return 'silent';
    case 'agent':
    case 'codex_agent':
    case 'workflow':
      return 'step';
    case 'tool_use': {
      if (
        STANDALONE_TOOL_NAMES.has(block.toolName) &&
        block.toolName !== 'Skill'
      ) {
        return 'break';
      }
      if (
        block.result?.visualRef ||
        SHOW_VISUAL_TOOL_ALIASES.includes(block.toolName)
      ) {
        return 'break';
      }
      if (
        readToolAuthRecoveryFailures(block.toolName, block.result).length > 0
      ) {
        return 'break';
      }
      if (keepsOwnRow?.(block) === true) return 'break';
      if (isAskUserQuestionToolName(block.toolName)) {
        return isAnsweredQuestion(block) ? 'break' : 'step';
      }
      return 'step';
    }
    default:
      return 'break';
  }
}

function isAnsweredQuestion(block: ToolUseBlock): boolean {
  if (!block.result || block.result.isError) return false;
  return (
    (parseAnsweredQuestions(block.input, block.result.output)?.length ?? 0) > 0
  );
}

function messageRole(
  message: DisplayMessage,
  keepsOwnRow?: KeepsOwnRow,
): CleanUnitRole {
  if (!canGroupStepMessage(message.role, message.blocks)) return 'break';
  let role: CleanUnitRole = 'silent';
  for (const block of message.blocks) {
    const blockRole = cleanBlockRole(block, keepsOwnRow);
    if (blockRole === 'break') return 'break';
    if (blockRole === 'step') role = 'step';
  }
  return role;
}

const cleanSplitMessages = new WeakMap<
  DisplayMessage,
  { keepsOwnRow: KeepsOwnRow | undefined; pieces: DisplayMessage[] }
>();

function splitAtBreaks(
  message: DisplayMessage,
  keepsOwnRow?: KeepsOwnRow,
): DisplayMessage[] {
  if (message.role !== 'assistant') return [message];
  const cached = cleanSplitMessages.get(message);
  if (cached !== undefined && cached.keepsOwnRow === keepsOwnRow)
    return cached.pieces;
  const isBreak = (block: DisplayBlock): boolean =>
    cleanBlockRole(block, keepsOwnRow) === 'break';
  const starts: number[] = [];
  let pieceIsBreak = false;
  message.blocks.forEach((block, index) => {
    if (index > 0 && rendersNothing(block)) return;
    const blockIsBreak = isBreak(block);
    if (index === 0 || blockIsBreak !== pieceIsBreak) starts.push(index);
    pieceIsBreak = blockIsBreak;
  });
  const pieces =
    starts.length < 2
      ? [message]
      : starts.map((start, index) => {
          const end = starts[index + 1] ?? message.blocks.length;
          const piece = {
            ...message,
            blocks: message.blocks.slice(start, end),
          };
          stepPieces.set(piece, {
            source: message,
            key: start === 0 ? message.id : `${message.id}#${String(start)}`,
            endsSource: end === message.blocks.length,
            blockOffset: start,
          });
          return piece;
        });
  cleanSplitMessages.set(message, { keepsOwnRow, pieces });
  return pieces;
}

export type CleanStepSegment =
  | { kind: 'message'; message: DisplayMessage }
  | {
      kind: 'steps';
      key: string;
      messages: readonly DisplayMessage[];
      steps: DisplayBlock[];
    };

export function segmentCleanSteps(
  messages: readonly DisplayMessage[],
  keepsOwnRow?: KeepsOwnRow,
): CleanStepSegment[] {
  return groupCleanSteps(
    messages.flatMap((message) => splitAtBreaks(message, keepsOwnRow)),
    (message) => messageRole(message, keepsOwnRow),
    (message) => stepPieceOf(message).key,
  ).map((segment) =>
    segment.kind === 'item'
      ? { kind: 'message', message: segment.item }
      : {
          kind: 'steps',
          key: segment.key,
          messages: segment.items,
          steps: stepsOf(segment.items),
        },
  );
}

export function describeCleanSteps(
  segment: Extract<CleanStepSegment, { kind: 'steps' }>,
  scope?: ToolDisplayScope,
  evidence?: TurnOutcomeEvidence,
  deniedToolUseIds?: ReadonlySet<string>,
): {
  label: string;
  failed: number;
  blocked: number;
  interrupted: number;
  thoughtsOnly: boolean;
  firstKind: StepKind | undefined;
} {
  const steps: CleanRunStep[] = [];
  for (const message of segment.messages) {
    for (const block of message.blocks) {
      if (block.type === 'tool_use') {
        steps.push({
          kind: isAskUserQuestionToolName(block.toolName)
            ? 'question'
            : stepKindOfBlock(block, scope),
          ...toolStepOutcome(
            block.result,
            evidence,
            deniedToolUseIds?.has(block.toolUseId),
          ),
        });
      } else if (isThinkingStep(block)) {
        steps.push({ kind: 'thinking' });
      } else if (
        block.type === 'agent' ||
        block.type === 'codex_agent' ||
        block.type === 'workflow'
      ) {
        steps.push({
          kind: 'agent',
          ...(block.type === 'codex_agent'
            ? { failed: codexAgentState(block).error }
            : toolStepOutcome(
                block.type === 'agent'
                  ? (block.taskOutputResult ?? block.result)
                  : block.result,
                evidence,
                deniedToolUseIds?.has(block.toolUseId),
              )),
        });
      } else if (block.type === 'text' && block.asyncQuestion) {
        steps.push({ kind: 'question' });
      }
    }
  }
  const { kind, ...summary } = describeCleanRun(steps);
  return { ...summary, firstKind: kind };
}

function toolStepOutcome(
  result: ToolUseBlock['result'],
  evidence?: TurnOutcomeEvidence,
  blockedByReceipt = false,
): {
  failed: boolean;
  blocked: boolean;
  pending?: boolean;
  interrupted?: boolean;
} {
  if (blockedByReceipt) return { failed: false, blocked: true };
  if (result === undefined || result === null) {
    return {
      failed: false,
      blocked: false,
      pending: true,
      interrupted:
        classifyTurnStepOutcome(undefined, false, evidence) === 'interrupted',
    };
  }
  const blocked =
    result.isError === true &&
    toolCallResultFrom({ output: result.output, isError: true }).kind ===
      'blocked';
  if (blocked) return { failed: false, blocked: true };
  if (result.interruption) {
    return { failed: false, blocked: false, interrupted: true };
  }
  if (result.isError !== true) return { failed: false, blocked: false };
  return { failed: !blocked, blocked };
}

function stepKindOfBlock(
  block: ToolStepBlock,
  scope?: ToolDisplayScope,
): StepKind {
  return block.type === 'thinking'
    ? 'thinking'
    : stepKindOfToolCall({
        toolName: block.toolName,
        family: getToolFamilyFromName(block.toolName, scope, block.input),
        input: block.input,
      });
}

export const TURN_COUNT_KINDS: Record<
  Exclude<keyof TurnSummaryCounts, 'messages'>,
  StepKind
> = {
  thinking: 'thinking',
  bash: 'command',
  read: 'read',
  readLines: 'read',
  writeEdit: 'edit',
  plan: 'other',
  fileEdit: 'edit',
  fileAdd: 'edit',
  fileDelete: 'edit',
  search: 'search',
  grep: 'search',
  web: 'web',
  agent: 'agent',
  workflow: 'agent',
  tasks: 'tasks',
  taskStop: 'other',
  skills: 'other',
  monitor: 'other',
  claude: 'other',
  scheduleWakeup: 'other',
  askUser: 'question',
  scriptOutput: 'command',
  watcher: 'other',
  canopy: 'other',
  graph: 'other',
  appAdvisor: 'other',
  pipelineEditor: 'other',
  computerUse: 'other',
  mcp: 'other',
  other: 'other',
};

export const TURN_COUNT_ORDER: readonly Exclude<
  keyof TurnSummaryCounts,
  'messages'
>[] = [
  'thinking',
  'bash',
  'read',
  'readLines',
  'writeEdit',
  'plan',
  'fileEdit',
  'fileAdd',
  'fileDelete',
  'search',
  'grep',
  'web',
  'agent',
  'workflow',
  'tasks',
  'taskStop',
  'skills',
  'monitor',
  'claude',
  'scheduleWakeup',
  'askUser',
  'scriptOutput',
  'watcher',
  'canopy',
  'graph',
  'appAdvisor',
  'pipelineEditor',
  'computerUse',
  'mcp',
  'other',
];

export function turnStepCounts(
  counts: TurnSummaryCounts,
): [StepKind, number][] {
  const result: [StepKind, number][] = [];
  for (const key of TURN_COUNT_ORDER) {
    if (counts[key] > 0) result.push([TURN_COUNT_KINDS[key], counts[key]]);
  }
  return result;
}

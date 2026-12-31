import type { ReactNode } from 'react';
import { isAgentDelegationCardData } from '@canopy/protocol/delegation';
import {
  classifyTurnStepOutcome,
  type RemoteControlChatMessage,
  type RemoteControlChatPart,
  type TurnOutcomeEvidence,
} from '@canopy/protocol/remote-control/shell';
import {
  canGroupStepMessage,
  describeCleanRun,
  getToolDisplayFamily,
  groupCleanSteps,
  isAskUserQuestionToolName,
  liveThinkingActivity,
  liveToolCallActivity,
  waitingToolCallActivity,
  NO_TOOL_APPROVAL_WAIT,
  readToolCallResult,
  toolCallResultFrom,
  stepKindIcon,
  stepKindOfToolCall,
  type ChatToolStepLive,
  type CleanRunStep,
  type CleanUnitRole,
  type PendingToolCall,
  type ToolApprovalWait,
} from '@canopy/ui-shared/components';
import { AgentIcon } from '@canopy/ui-shared/icons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import { normalizeChatMessageParts } from './ChatMessageView';
import { readAgentSubParts } from './ChatPartView';

/**
 * The clean chat look on the web transcript: every step between two
 * replies is one line, as on desktop (`groupCleanSteps`). A message that
 * carries both steps and its reply text splits into a steps piece and a text
 * piece, so the steps can join the run before the reply.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readText(part: RemoteControlChatPart): string {
  const data = isRecord(part.data) ? part.data : {};
  return typeof data.text === 'string' ? data.text : '';
}

function readToolName(data: Record<string, unknown>): string {
  return typeof data.toolName === 'string'
    ? data.toolName
    : typeof data.name === 'string'
      ? data.name
      : 'tool';
}

function readInput(data: Record<string, unknown>): string {
  const raw = data.input;
  if (typeof raw === 'string') return raw;
  if (raw === undefined || raw === null) return '';
  try {
    return JSON.stringify(raw);
  } catch {
    return '';
  }
}

/** What one (normalized) part is to the clean look's grouping. */
function partRole(part: RemoteControlChatPart): CleanUnitRole {
  const data = isRecord(part.data) ? part.data : {};
  switch (part.kind) {
    case 'thinking':
      return readText(part).trim() === '' ? 'silent' : 'step';
    case 'agent':
      return 'step';
    case 'tool_use': {
      const toolName = readToolName(data);
      if (toolName === 'EnterPlanMode') return 'silent';
      if (toolName === 'ExitPlanMode') return 'break';
      // A question shows its form, then its answers, where the person reads
      // the turn.
      if (isAskUserQuestionToolName(toolName)) return 'break';
      return 'step';
    }
    case 'tool_result':
      return isRecord(data.visual) ? 'break' : 'silent';
    case 'text':
      return readText(part).trim() === '' ? 'silent' : 'break';
    case 'turn_timer':
    case 'mcp_activation':
      return 'silent';
    default:
      return 'break';
  }
}

interface CleanUnit {
  readonly message: RemoteControlChatMessage;
  readonly key: string;
  readonly role: CleanUnitRole;
}

const unitCache = new WeakMap<RemoteControlChatMessage, readonly CleanUnit[]>();

function unitsOf(message: RemoteControlChatMessage): readonly CleanUnit[] {
  const cached = unitCache.get(message);
  if (cached) return cached;
  const parts = normalizeChatMessageParts(message.parts ?? []);
  let units: CleanUnit[];
  if (!canGroupStepMessage(message.role, parts, message.text)) {
    units = [{ message, key: message.messageId, role: 'break' }];
  } else {
    const roles = parts.map(partRole);
    const hasText = message.text.trim() !== '';
    if (roles.includes('break')) {
      units = [{ message, key: message.messageId, role: 'break' }];
    } else {
      const stepRole: CleanUnitRole = roles.includes('step')
        ? 'step'
        : 'silent';
      if (!hasText) {
        units = [{ message, key: message.messageId, role: stepRole }];
      } else if (parts.length === 0) {
        units = [{ message, key: message.messageId, role: 'break' }];
      } else {
        // Steps and the reply in the order the message wrote them: a host
        // marks the first part after the text (CAN-9614). Without the mark,
        // as from an older host, the steps come first.
        const terminal =
          message.status === 'failed' || message.status === 'cancelled';
        const raw = message.parts ?? [];
        const textAt = raw.findIndex((part) => part.followsText === true);
        const split = textAt < 0 ? raw.length : textAt;
        const steps = (from: number, to: number, key: string): CleanUnit[] => {
          const slice = raw.slice(from, to);
          const role: CleanUnitRole = normalizeChatMessageParts(slice)
            .map(partRole)
            .includes('step')
            ? 'step'
            : 'silent';
          return slice.length === 0
            ? []
            : [
                {
                  message: {
                    ...message,
                    text: '',
                    parts: slice,
                    ...(terminal ? { status: 'complete' as const } : {}),
                  },
                  key,
                  role,
                },
              ];
        };
        units = [
          ...steps(0, split, message.messageId),
          {
            message: { ...message, parts: [] },
            key: `${message.messageId}#text`,
            role: 'break',
          },
          ...steps(split, raw.length, `${message.messageId}#${String(split)}`),
        ];
      }
    }
  }
  unitCache.set(message, units);
  return units;
}

export type CleanTurnSegment =
  | {
      readonly kind: 'message';
      readonly key: string;
      readonly message: RemoteControlChatMessage;
    }
  | {
      readonly kind: 'steps';
      readonly key: string;
      readonly messages: readonly {
        key: string;
        message: RemoteControlChatMessage;
      }[];
    };

export function segmentCleanTurn(
  messages: readonly RemoteControlChatMessage[],
): CleanTurnSegment[] {
  return groupCleanSteps(
    messages.flatMap(unitsOf),
    (unit) => unit.role,
    (unit) => unit.key,
  ).map((segment) =>
    segment.kind === 'item'
      ? {
          kind: 'message',
          key: segment.item.key,
          message: segment.item.message,
        }
      : {
          kind: 'steps',
          key: segment.key,
          messages: segment.items.map(({ key, message }) => ({
            key,
            message,
          })),
        },
  );
}

export function stepParts(
  segment: Extract<CleanTurnSegment, { kind: 'steps' }>,
): RemoteControlChatPart[] {
  return segment.messages.flatMap(({ message }) =>
    normalizeChatMessageParts(message.parts ?? []).filter(
      (part) => partRole(part) === 'step',
    ),
  );
}

/**
 * What a run did, counted, and how many of its steps failed, were blocked
 * or were interrupted, each at most once. A call without a result counts as
 * interrupted only with `evidence` that its turn settled with every result
 * loaded, the same rule the turn's outcome counts use.
 */
export function describeCleanTurnSteps(
  segment: Extract<CleanTurnSegment, { kind: 'steps' }>,
  evidence?: TurnOutcomeEvidence,
): {
  label: string;
  failed: number;
  blocked: number;
  interrupted: number;
  thoughtsOnly: boolean;
  icon: ReactNode;
} {
  const steps: CleanRunStep[] = stepParts(segment).map((part) => {
    const data = isRecord(part.data) ? part.data : {};
    if (part.kind === 'thinking') return { kind: 'thinking' };
    if (part.kind === 'agent') {
      const result = toolCallResultFrom({
        output: typeof data.result === 'string' ? data.result : '',
        isError: data.isError === true,
      });
      // Native agents own their lifecycle; Codex agents have no paired result.
      // Parent-turn completeness cannot establish their interruption.
      return {
        kind: 'agent',
        blocked: result.kind === 'blocked',
        pending: data.result === undefined,
      };
    }
    const toolName = readToolName(data);
    const input = readInput(data);
    const family = getToolDisplayFamily(toolName, input, part.toolFamily);
    const result = readToolCallResult(data.result);
    const resultKind = result?.kind;
    return {
      kind: stepKindOfToolCall({ toolName, family, input }),
      pending: result === null,
      failed: resultKind === 'error',
      blocked: resultKind === 'blocked',
      interrupted:
        resultKind === 'interrupted' ||
        (result === null &&
          classifyTurnStepOutcome(undefined, false, evidence) ===
            'interrupted'),
    };
  });
  const { kind, ...summary } = describeCleanRun(steps);
  return {
    ...summary,
    icon: kind ? stepKindIcon(kind) : undefined,
  };
}

const THINKING = liveThinkingActivity();

function pendingToolCall(
  part: RemoteControlChatPart,
): PendingToolCall | undefined {
  if (part.kind !== 'tool_use') return undefined;
  const data = isRecord(part.data) ? part.data : {};
  if (readToolCallResult(data.result) !== null) return undefined;
  return {
    toolName: readToolName(data),
    input: readInput(data),
    ...(typeof data.toolUseId === 'string'
      ? { toolUseId: data.toolUseId }
      : {}),
  };
}

function pendingHelperParts(
  part: RemoteControlChatPart,
): RemoteControlChatPart[] | undefined {
  if (
    part.kind !== 'agent' ||
    !isRecord(part.data) ||
    part.data.result !== undefined ||
    managedHelperSettled(part.data)
  )
    return undefined;
  return normalizeChatMessageParts(readAgentSubParts(part.data));
}

/** A question still waiting on its answer holds the turn for its own form. */
export function isPendingQuestion(part: RemoteControlChatPart): boolean {
  if (part.kind === 'agent')
    return pendingHelperParts(part)?.some(isPendingQuestion) ?? false;
  return (
    part.kind === 'tool_use' &&
    isRecord(part.data) &&
    isAskUserQuestionToolName(readToolName(part.data)) &&
    readToolCallResult(part.data.result) === null
  );
}

/** Any run may hold an approval. Only the tail shows ordinary activity. */
export function cleanLiveActivity(
  segment: Extract<CleanTurnSegment, { kind: 'steps' }> | undefined,
  workingLabel?: string | null,
  approvalWait: ToolApprovalWait = NO_TOOL_APPROVAL_WAIT,
  isTail = true,
): ChatToolStepLive | undefined {
  if (!isTail && approvalWait === NO_TOOL_APPROVAL_WAIT) return undefined;
  const parts = segment ? stepParts(segment) : [];
  const waiting = waitingToolCallActivity(
    parts,
    approvalWait,
    pendingToolCall,
    pendingHelperParts,
  );
  if (waiting || !isTail) return waiting;
  const thinking = workingLabel ? liveThinkingActivity(workingLabel) : THINKING;
  const last = parts[parts.length - 1];
  if (!last) return thinking;
  const call = pendingToolCall(last);
  if (call) return liveToolCallActivity(call, approvalWait);
  const data = isRecord(last.data) ? last.data : {};
  if (
    last.kind === 'agent' &&
    data.result === undefined &&
    !managedHelperSettled(data)
  ) {
    const id = agentActivityId(data);
    return {
      ...(id === undefined ? {} : { id }),
      label:
        typeof data.description === 'string' && data.description !== '' ? (
          <span className={REPLAY_BLOCK_CLASS}>{data.description}</span>
        ) : (
          'Running a helper agent'
        ),
      icon: <AgentIcon />,
    };
  }
  // A finished sibling must not suggest work while another run waits.
  return approvalWait === NO_TOOL_APPROVAL_WAIT ? thinking : undefined;
}

/**
 * What names a running helper on the live line, so its words are held like
 * any call's: a native helper's tool use, a Codex helper's spawn call, or a
 * managed helper's delegation.
 */
function agentActivityId(data: Record<string, unknown>): string | undefined {
  if (typeof data.toolUseId === 'string') return data.toolUseId;
  if (typeof data.callId === 'string') return data.callId;
  if (isAgentDelegationCardData(data.delegation))
    return data.delegation.delegationId;
  return undefined;
}

/**
 * Whether a managed helper has finished. Its card keeps no `result`: the
 * delegation carries the status instead, so a finished one would otherwise
 * read as running and hold the next call's words.
 */
function managedHelperSettled(data: Record<string, unknown>): boolean {
  return (
    isAgentDelegationCardData(data.delegation) &&
    data.delegation.status !== 'pending' &&
    data.delegation.status !== 'running'
  );
}

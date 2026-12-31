import { memo, type JSX, type ReactNode } from 'react';
import {
  ChatToolStepGroup,
  liveThinkingActivity,
  liveToolCallActivity,
  NO_TOOL_APPROVAL_WAIT,
  stepKindIcon,
  useToolApprovalWait,
  waitingToolCallActivity,
  type ChatToolStepLive,
  type ToolApprovalWait,
} from '@canopy/ui-shared/components';
import { AgentIcon, QuestionMarkIcon } from '@canopy/ui-shared/icons';
import { isAskUserQuestionToolName } from '@/lib/canopy-tool-aliases';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { brand } from '@/lib/brand';
import type { TurnOutcomeEvidence } from '@canopy/protocol/remote-control/shell';
import {
  cleanBlockRole,
  describeCleanSteps,
  type CleanStepSegment,
} from './tool-step-groups';
import { codexAgentState } from './agent-block-state';

type CleanStepsSegment = Extract<CleanStepSegment, { kind: 'steps' }>;

function replayBlocked(label: ReactNode): JSX.Element {
  return <span className={POSTHOG_REPLAY_BLOCK_CLASS}>{label}</span>;
}

function liveActivity(
  segment: CleanStepsSegment | undefined,
  workingLabel: string | undefined,
  scope: { isCodeReview?: boolean; trustedMcpNamespace: string },
  approvalWait: ToolApprovalWait,
  isTail: boolean,
): ChatToolStepLive | undefined {
  const waiting = waitingToolCallActivity(
    segment?.steps ?? [],
    approvalWait,
    (step) =>
      step.type === 'tool_use' && step.result === undefined ? step : undefined,
    (step) => ('subBlocks' in step ? step.subBlocks : undefined),
    scope,
  );
  if (waiting || !isTail) return waiting;
  if (!segment) return liveThinkingActivity(workingLabel);
  const thinking =
    approvalWait === NO_TOOL_APPROVAL_WAIT
      ? liveThinkingActivity(workingLabel)
      : undefined;
  const messages = segment.messages;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const blocks = messages[index].blocks;
    for (let at = blocks.length - 1; at >= 0; at -= 1) {
      const block = blocks[at];
      if (cleanBlockRole(block) !== 'step') continue;
      if (block.type === 'text' && block.asyncQuestion) {
        return { label: 'Waiting for your answer', icon: <QuestionMarkIcon /> };
      }
      if (block.type === 'tool_use' && block.result === undefined) {
        if (isAskUserQuestionToolName(block.toolName)) {
          return {
            id: block.toolUseId,
            label: 'Waiting for your answer',
            icon: <QuestionMarkIcon />,
          };
        }
        return liveToolCallActivity(block, approvalWait, scope);
      }
      if (
        (block.type === 'agent' || block.type === 'workflow') &&
        block.result === undefined
      ) {
        return {
          id: block.toolUseId,
          label:
            block.type === 'agent'
              ? block.description
                ? replayBlocked(block.description)
                : 'Running a helper agent'
              : block.workflowName,
          icon: <AgentIcon />,
        };
      }
      if (block.type === 'codex_agent' && codexAgentState(block).running) {
        const words = block.description || block.displayName;
        return {
          id: block.callId,
          label: words ? replayBlocked(words) : 'Running a helper agent',
          icon: <AgentIcon />,
        };
      }
      return thinking;
    }
  }
  return thinking;
}

export const CleanToolStepGroup = memo(function CleanToolStepGroup({
  segment,
  live,
  workingLabel,
  forceExpanded = false,
  forceExpandedFor,
  openRequest,
  isCodeReviewChat,
  outcomeEvidence,
  deniedToolUseIds,
  bareChildren,
  children,
}: {
  segment?: CleanStepsSegment;
  live: boolean;
  workingLabel?: string;
  forceExpanded?: boolean;
  forceExpandedFor?: string;
  openRequest?: object;
  isCodeReviewChat?: boolean;
  outcomeEvidence?: TurnOutcomeEvidence;
  deniedToolUseIds?: ReadonlySet<string>;
  bareChildren?: boolean;
  children?: ReactNode;
}): JSX.Element {
  const scope = {
    isCodeReview: isCodeReviewChat,
    trustedMcpNamespace: brand.tools.namespace,
  };
  const approvalWait = useToolApprovalWait();
  const done = segment
    ? describeCleanSteps(segment, scope, outcomeEvidence, deniedToolUseIds)
    : undefined;
  return (
    <ChatToolStepGroup
      summary={done?.label ?? ''}
      failedCount={done?.failed ?? 0}
      blockedCount={done?.blocked ?? 0}
      interruptedCount={done?.interrupted ?? 0}
      icon={done?.firstKind ? stepKindIcon(done.firstKind) : undefined}
      forceExpanded={forceExpanded}
      forceExpandedFor={forceExpandedFor}
      openRequest={openRequest}
      thoughtsOnly={done?.thoughtsOnly}
      bareChildren={bareChildren}
      live={liveActivity(segment, workingLabel, scope, approvalWait, live)}
    >
      {children}
    </ChatToolStepGroup>
  );
});

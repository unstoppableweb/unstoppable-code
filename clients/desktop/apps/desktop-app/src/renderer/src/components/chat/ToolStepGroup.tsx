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

/** Words that can carry paths, commands or task text stay out of replay. */
function replayBlocked(label: ReactNode): JSX.Element {
  return <span className={POSTHOG_REPLAY_BLOCK_CLASS}>{label}</span>;
}

/** A held call stays visible even when a later reply ends its run. */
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
  // A finished sibling must not suggest work while another run waits.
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
      // A Codex helper runs until its status says otherwise; it has no
      // result of its own.
      if (block.type === 'codex_agent' && codexAgentState(block).running) {
        const words = block.description || block.displayName;
        return {
          id: block.callId,
          label: words ? replayBlocked(words) : 'Running a helper agent',
          icon: <AgentIcon />,
        };
      }
      // The newest step is done (or is a thought): the agent is thinking
      // about the next one.
      return thinking;
    }
  }
  return thinking;
}

/**
 * Clean chat look: one closed line for every step between two replies.
 * Done, it counts what the run did ("Ran 4 commands, read 2 files · 1
 * failed"); as the running turn's tail (`live`) it shimmers what the turn is
 * doing now in the same place, and still opens to the run's steps. Without a
 * segment it is the running turn's "Thinking" line, which the next run takes
 * over in place.
 */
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
  /** The run is the running turn's tail. */
  live: boolean;
  /** Replaces "Thinking" while the turn waits on something else. */
  workingLabel?: string;
  forceExpanded?: boolean;
  /** Which hit forced the group open; see `ChatToolStepGroup`. */
  forceExpandedFor?: string;
  /** Opens the line as saved state once per new object (a call reveal). */
  openRequest?: object;
  isCodeReviewChat?: boolean;
  /**
   * Whether the turn settled with every result loaded, so a call without a
   * result counts as interrupted; the turn's outcome counts use the same.
   */
  outcomeEvidence?: TurnOutcomeEvidence;
  /** Authoritative denials, including receipts outside this run. */
  deniedToolUseIds?: ReadonlySet<string>;
  /** The opened content has no text inset of its own (the live thought). */
  bareChildren?: boolean;
  /** The run's steps, rendered when the line is open. */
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

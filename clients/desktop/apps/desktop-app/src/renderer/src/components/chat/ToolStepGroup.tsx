import { memo, type JSX, type ReactNode } from 'react';
import {
  ChatToolStepGroup,
  liveThinkingActivity,
  liveToolCallActivity,
  stepKindIcon,
  useToolApprovalWait,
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
  stepsBeforeLiveWindow,
  type CleanStepSegment,
} from './tool-step-groups';
import { codexAgentState } from './agent-block-state';

type CleanStepsSegment = Extract<CleanStepSegment, { kind: 'steps' }>;

/** Words that can carry paths, commands or task text stay out of replay. */
function replayBlocked(label: ReactNode): JSX.Element {
  return <span className={POSTHOG_REPLAY_BLOCK_CLASS}>{label}</span>;
}

/**
 * What the running turn is doing now, from the last step of its live run. A
 * call the turn's approvals hold says it waits instead of shimmering.
 */
function liveActivity(
  segment: CleanStepsSegment | undefined,
  workingLabel: string | undefined,
  scope: { isCodeReview?: boolean; trustedMcpNamespace: string },
  approvalWait: ToolApprovalWait,
): ChatToolStepLive {
  const thinking = {
    ...liveThinkingActivity(workingLabel),
    showWhenUngrouped: true,
  };
  const messages = segment?.messages ?? [];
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
      return block.type === 'thinking'
        ? { ...thinking, showWhenUngrouped: false }
        : thinking;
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
  alwaysFolded = false,
  live,
  workingLabel,
  forceExpanded = false,
  forceExpandedFor,
  openRequest,
  isCodeReviewChat,
  liveSteps,
  hiddenSteps,
  trailingActivity,
  outcomeEvidence,
  deniedToolUseIds,
  bareChildren,
  children,
}: {
  segment?: CleanStepsSegment;
  /**
   * Compact: the run is one closed line from its first step to its last, so
   * its rows never swap for a line as steps arrive. While it is the running
   * turn's tail (`live`) that line says what the turn does now.
   */
  alwaysFolded?: boolean;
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
  /** "Show only recent steps": the newest steps, under the closed line. */
  liveSteps?: ReactNode;
  hiddenSteps?: ReactNode;
  trailingActivity?: ReactNode;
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
  // "Recent": the newest steps show under the line, so the line counts only
  // the steps before them and the running step is not said twice. With no
  // earlier step there is nothing to count, so the steps show on their own.
  const hidden =
    segment && liveSteps !== undefined
      ? stepsBeforeLiveWindow(segment.messages)
      : undefined;
  const done = segment
    ? describeCleanSteps(
        hidden === undefined ? segment : { ...segment, messages: hidden },
        scope,
        outcomeEvidence,
        deniedToolUseIds,
      )
    : undefined;
  const countedSteps = segment
    ? (hidden ?? segment.messages).reduce(
        (count, message) =>
          count +
          message.blocks.filter(
            (block) =>
              cleanBlockRole(block) === 'step' && block.type !== 'thinking',
          ).length,
        0,
      )
    : 0;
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
      liveSteps={liveSteps}
      hiddenSteps={hiddenSteps}
      trailingActivity={trailingActivity}
      bareChildren={bareChildren}
      collapsedStepCount={
        // Compact keeps a run one closed line, except a finished run that
        // only thought: its thoughts stay their own rows, one click from the
        // text. The running turn's tail is a line even then, so a thought
        // never swaps a row for a line when the first call follows it.
        segment && (!alwaysFolded || (countedSteps === 0 && !live))
          ? countedSteps
          : undefined
      }
      {...(live && hidden === undefined
        ? {
            live: liveActivity(segment, workingLabel, scope, approvalWait),
          }
        : {})}
    >
      {children}
    </ChatToolStepGroup>
  );
});

import { memo, type JSX } from 'react';
import type { SubagentNode, SubagentTree } from '@canopy/agent-transcript';
import {
  subagentsFoldedParentsAccessibleLabel,
  subagentsFoldedParentsLabel,
  subagentsMoreBelowAccessibleLabel,
  subagentsMoreBelowLabel,
  subagentsMoreBelowLiveLabel,
  subagentsRootActiveLabel,
  subagentWorkflowPhasePositionLabel,
  SUBAGENT_DETAIL_SEPARATOR,
} from '../subagent-copy';
import { ChatIcon, ChevronRightIcon } from '../../../../icons/AppIcons';
import { REPLAY_MASK_CLASS } from '../../../../lib/replay-privacy';
import { SubagentStatusGlyph } from '../common/SubagentStatusGlyph';
import {
  SubagentWorkflowMark,
  SubagentWorkflowPhaseCountText,
  SubagentWorkflowRunStatusText,
  subagentWorkflowPhases,
  subagentWorkflowRunOf,
  subagentWorkflowRunPhaseLine,
} from '../common/SubagentWorkflow';

export interface SubagentRootCardProps {
  readonly title: string;
  readonly activeCount: number;
  readonly selected?: boolean;
}

function cardShell(selected: boolean): string {
  return `flex h-full w-full min-w-0 flex-col justify-center gap-1 rounded-lg border bg-card px-2.5 py-1.5 text-left ${selected ? 'border-line-accent ring-2 ring-line-accent/30' : ''}`;
}

export const SubagentRootCard = memo(function SubagentRootCard({
  title,
  activeCount,
  selected = false,
}: SubagentRootCardProps): JSX.Element {
  return (
    <div className={cardShell(selected)}>
      <span className="flex w-full min-w-0 items-center gap-1.5">
        <span className="inline-flex shrink-0 fg-secondary">
          <ChatIcon size={14} aria-hidden />
        </span>
        <span
          className={`${REPLAY_MASK_CLASS} min-w-0 flex-1 truncate text-xs font-medium fg-primary`}
        >
          {title}
        </span>
      </span>
      <span className="w-full truncate text-2xs fg-tertiary">
        {subagentsRootActiveLabel(activeCount)}
      </span>
    </div>
  );
});

SubagentRootCard.displayName = 'SubagentRootCard';

export interface SubagentWorkflowRunCardProps {
  readonly tree: SubagentTree;
  readonly run: SubagentNode;
  readonly selected?: boolean;
}

export const SubagentWorkflowRunCard = memo(function SubagentWorkflowRunCard({
  tree,
  run,
  selected = false,
}: SubagentWorkflowRunCardProps): JSX.Element {
  const phaseLine = subagentWorkflowRunPhaseLine(tree, run);
  return (
    <div className={cardShell(selected)}>
      <span className="flex w-full min-w-0 items-center gap-1.5">
        <SubagentWorkflowMark size={12} />
        <span
          className={`${REPLAY_MASK_CLASS} min-w-0 flex-1 truncate text-xs font-medium fg-primary`}
        >
          {run.title}
        </span>
      </span>
      <span className="flex w-full min-w-0 items-center gap-1.5 text-2xs">
        <SubagentStatusGlyph status={run.status} size={10} />
        <span className="min-w-0 flex-1 truncate">
          <SubagentWorkflowRunStatusText tree={tree} run={run} />
        </span>
      </span>
      <span className="w-full truncate text-2xs fg-tertiary">
        {phaseLine.label}
        {phaseLine.phaseTitle ? (
          <>
            {SUBAGENT_DETAIL_SEPARATOR}
            <span className={REPLAY_MASK_CLASS}>{phaseLine.phaseTitle}</span>
          </>
        ) : null}
      </span>
    </div>
  );
});

SubagentWorkflowRunCard.displayName = 'SubagentWorkflowRunCard';

export interface SubagentWorkflowPhaseCardProps {
  readonly tree: SubagentTree;
  readonly phase: SubagentNode;
}

export const SubagentWorkflowPhaseCard = memo(
  function SubagentWorkflowPhaseCard({
    tree,
    phase,
  }: SubagentWorkflowPhaseCardProps): JSX.Element {
    const run = subagentWorkflowRunOf(tree, phase);
    const phaseCount =
      phase.workflow?.phaseCount ??
      run?.workflow?.phaseCount ??
      (run ? subagentWorkflowPhases(tree, run).length : 0);
    const phaseIndex = phase.workflow?.phaseIndex ?? 0;
    return (
      <div className="flex h-full w-full min-w-0 flex-col justify-center gap-0.5 rounded-md border border-dashed bg-base px-2.5 text-left text-2xs">
        <span className="flex min-w-0 items-center gap-1.5">
          <span
            className={`${REPLAY_MASK_CLASS} min-w-0 flex-1 truncate font-medium fg-secondary`}
          >
            {phase.title}
          </span>
          <span className="shrink-0 tabular-nums fg-tertiary">
            {subagentWorkflowPhasePositionLabel(phaseIndex, phaseCount)}
          </span>
        </span>
        <span className="min-w-0 truncate">
          <SubagentWorkflowPhaseCountText tree={tree} phase={phase} />
        </span>
      </div>
    );
  },
);

SubagentWorkflowPhaseCard.displayName = 'SubagentWorkflowPhaseCard';

export interface SubagentMoreBelowCardProps {
  readonly hiddenCount: number;
  readonly hiddenLiveCount: number;
}

export const SubagentMoreBelowCard = memo(function SubagentMoreBelowCard({
  hiddenCount,
  hiddenLiveCount,
}: SubagentMoreBelowCardProps): JSX.Element {
  return (
    <div
      aria-label={subagentsMoreBelowAccessibleLabel(hiddenCount)}
      className="flex h-full w-full min-w-0 items-center gap-1.5 rounded-md border border-dashed bg-base px-2.5 text-2xs fg-secondary"
    >
      <span className="min-w-0 flex-1 truncate text-left">
        {subagentsMoreBelowLabel(hiddenCount)}
      </span>
      {hiddenLiveCount > 0 ? (
        <span className="shrink-0 fg-info">
          {subagentsMoreBelowLiveLabel(hiddenLiveCount)}
        </span>
      ) : null}
      <ChevronRightIcon size="sm" aria-hidden className="shrink-0" />
    </div>
  );
});

SubagentMoreBelowCard.displayName = 'SubagentMoreBelowCard';

export interface SubagentFoldedParentsCardProps {
  readonly rootTitle: string;
  readonly ancestors: readonly SubagentNode[];
}

export const SubagentFoldedParentsCard = memo(
  function SubagentFoldedParentsCard({
    rootTitle,
    ancestors,
  }: SubagentFoldedParentsCardProps): JSX.Element {
    return (
      <div
        aria-label={subagentsFoldedParentsAccessibleLabel(ancestors.length)}
        className="flex h-full w-full min-w-0 flex-col justify-center gap-0.5 rounded-md border border-dashed bg-base px-2.5 text-left text-2xs fg-tertiary"
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="inline-flex shrink-0">
            <ChatIcon size="sm" aria-hidden />
          </span>
          <span className="min-w-0 truncate">{rootTitle}</span>
        </span>
        <span className="min-w-0 truncate">
          {subagentsFoldedParentsLabel(ancestors)}
        </span>
      </div>
    );
  },
);

SubagentFoldedParentsCard.displayName = 'SubagentFoldedParentsCard';

import { Stack } from '../../primitives/Stack';
import { useEffect, useState, type JSX, type ReactNode } from 'react';
import { RevertIcon } from '../../icons/AppIcons';
import type {
  TurnOutcomeCounts,
  TurnOutcomeStepDetail,
} from '@canopy/protocol/remote-control/shell';
import { CollapsedTurnSummary, type TurnSummary } from './CollapsedTurnSummary';
import { STEP_GROUP_BODY_CLASS, StepRow } from './StepRow';
import {
  resolveTurnCompletionStatus,
  type TurnCompletionStatus,
} from './turn-completion-status';

export interface TurnGroupProps {
  userBubble: ReactNode;
  intermediateBlocks?: ReactNode;
  intermediateSummary?: TurnSummary;
  intermediateElapsedMs?: number;
  intermediateOutcomes?: TurnOutcomeCounts;
  completionStatus?: TurnCompletionStatus;
  intermediateOutcomeSteps?: readonly TurnOutcomeStepDetail[];
  collapsedByDefault?: boolean;
  reverted?: boolean;
  revertedPreview?: string;
  finalBlocks: ReactNode;
  turnTimerSlot?: ReactNode;
  trailingSlot?: ReactNode;
  dataTestId?: string;
}

export function TurnGroup({
  userBubble,
  intermediateBlocks,
  intermediateSummary,
  intermediateElapsedMs,
  intermediateOutcomes,
  completionStatus,
  intermediateOutcomeSteps,
  collapsedByDefault = true,
  reverted = false,
  revertedPreview,
  finalBlocks,
  turnTimerSlot,
  trailingSlot,
  dataTestId,
}: TurnGroupProps): JSX.Element {
  const [isCollapsed, setIsCollapsed] = useState(collapsedByDefault);
  const [isRevertedCollapsed, setIsRevertedCollapsed] = useState(reverted);

  useEffect(() => {
    if (reverted) {
      setIsRevertedCollapsed(true);
    }
  }, [reverted]);

  const hasIntermediate = intermediateBlocks != null;
  const hasSummary = intermediateSummary != null;

  const revertedHeader = (
    <RevertedTurnHeader
      isOpen={!isRevertedCollapsed}
      onToggle={(): void => setIsRevertedCollapsed((value) => !value)}
      preview={revertedPreview}
    />
  );

  if (reverted && isRevertedCollapsed) {
    return (
      <div
        className="-ml-3 flex flex-col gap-2 border-l-2 border-line-attention/40 pl-3 opacity-60"
        role="group"
        aria-label="Reverted turn"
        data-testid={dataTestId}
        data-reverted="true"
        data-reverted-collapsed="true"
      >
        {revertedHeader}
      </div>
    );
  }

  const content = (
    <>
      {reverted && revertedHeader}
      {userBubble}

      {hasIntermediate && hasSummary ? (
        <>
          <CollapsedTurnSummary
            summary={intermediateSummary}
            elapsedMs={intermediateElapsedMs}
            completionStatus={
              completionStatus ??
              resolveTurnCompletionStatus({
                settled: true,
                outcomes: intermediateOutcomes,
              })
            }
            outcomes={intermediateOutcomes}
            recoveredFailed={
              intermediateOutcomeSteps?.filter((step) => step.recovered).length
            }
            outcomeSteps={intermediateOutcomeSteps}
            isExpanded={!isCollapsed}
            onToggle={(): void => setIsCollapsed((prev) => !prev)}
          />
          {!isCollapsed && (
            <div
              className={`animate-collapse-in ${STEP_GROUP_BODY_CLASS}`}
              data-testid="turn-group-intermediate-region"
            >
              {intermediateBlocks}
            </div>
          )}
        </>
      ) : hasIntermediate ? (
        <Stack gap="inline" data-testid="turn-group-intermediate-region">
          {intermediateBlocks}
        </Stack>
      ) : null}

      {finalBlocks}
      {trailingSlot}
      {turnTimerSlot}
    </>
  );

  if (reverted) {
    return (
      <div
        className="-ml-3 flex flex-col gap-2 border-l-2 border-line-attention/40 pl-3 opacity-60"
        role="group"
        aria-label="Reverted turn"
        data-testid={dataTestId}
        data-reverted="true"
        data-reverted-collapsed="false"
      >
        {content}
      </div>
    );
  }

  return (
    <Stack data-testid={dataTestId} gap="inline">
      {content}
    </Stack>
  );
}

export function RevertedTurnHeader({
  isOpen,
  onToggle,
  preview,
}: {
  isOpen: boolean;
  onToggle: () => void;
  preview?: string;
}): JSX.Element {
  return (
    <div className="px-2">
      <StepRow
        meta
        step
        expandable
        isOpen={isOpen}
        onToggle={onToggle}
        ariaLabel={isOpen ? 'Collapse reverted turn' : 'Expand reverted turn'}
        icon={<RevertIcon size="sm" aria-hidden="true" />}
        label="Reverted turn"
        detail={preview || undefined}
      />
    </div>
  );
}

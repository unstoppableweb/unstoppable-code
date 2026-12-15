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
  /** Pre-rendered user-message bubble (typically a `UserBubble` instance). */
  userBubble: ReactNode;
  /**
   * Pre-rendered intermediate region children. Hosts pass the recursive
   * block-renderer output for the intermediate assistant messages. The
   * component owns when to actually mount them based on collapse state.
   */
  intermediateBlocks?: ReactNode;
  /**
   * Aggregate counts behind the finished turn's header. Omit when the host
   * doesn't have the summary (component still renders the intermediate
   * region in that case).
   */
  intermediateSummary?: TurnSummary;
  /**
   * Wall-clock duration of the collapsed turn, forwarded to
   * {@link CollapsedTurnSummary} so its header reads "Worked for 12s".
   * Optional; omitted, the header reads "Worked".
   */
  intermediateElapsedMs?: number;
  /**
   * Blocked and errored counts for the collapsed row. Omit when the host has
   * no outcome metadata.
   */
  intermediateOutcomes?: TurnOutcomeCounts;
  /** The host's resolved end; this display wrapper only renders settled turns. */
  completionStatus?: TurnCompletionStatus;
  /**
   * The steps behind `intermediateOutcomes`, for the outcome tooltip. This
   * primitive has no way to reveal a row, so the outcome only describes them.
   */
  intermediateOutcomeSteps?: readonly TurnOutcomeStepDetail[];
  /** Whether the intermediate region defaults to collapsed. Defaults to `true`. */
  collapsedByDefault?: boolean;
  /** True when this turn was reverted by a later marker. */
  reverted?: boolean;
  /** Optional preview of the user prompt rendered alongside the reverted bar. */
  revertedPreview?: string;
  /** Pre-rendered final-assistant-message blocks. */
  finalBlocks: ReactNode;
  /** Optional pre-rendered TurnTimer / fork-action slot. */
  turnTimerSlot?: ReactNode;
  /** Optional post-final slot (e.g. diff summary card). */
  trailingSlot?: ReactNode;
  /** Test ID hook for automation on the outer wrapper. */
  dataTestId?: string;
}

/**
 * Pure display turn-group wrapper. Renders the user message, an optional
 * collapsed-by-default intermediate region (driven by `intermediateSummary`
 * + the host's pre-rendered `intermediateBlocks`), the final assistant
 * blocks, an optional turn-timer slot, and the optional reverted fade.
 *
 * All stateful concerns (revert handler wiring, fork buttons, copy/expand
 * persistence) live in the host wrappers — this primitive only owns the
 * local expand toggle + the reverted-fade visual treatment.
 */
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
            // Counted from the same marks the card shows, so the header's
            // "N recovered" and the step badges always agree.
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

/**
 * A reverted turn's one row, on desktop and on the shared-run page: "Reverted
 * turn" and the prompt it answered, opening the turn like any step row.
 */
export function RevertedTurnHeader({
  isOpen,
  onToggle,
  preview,
}: {
  isOpen: boolean;
  onToggle: () => void;
  /** The start of the turn's prompt. */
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

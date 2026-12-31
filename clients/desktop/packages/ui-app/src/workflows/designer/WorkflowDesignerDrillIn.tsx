'use client';

import type { JSX, ReactNode } from 'react';
import { Button, Surface } from '@canopy/ui-shared/components';
import {
  BackIcon,
  ChevronLeftMediumIcon,
  ChevronRightIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import type { DesignerOutlineRow } from './designer-outline';

export interface WorkflowDesignerDrillInProps {
  readonly workflowName: string;
  readonly onBack: () => void;
  readonly position: { readonly index: number; readonly count: number } | null;
  readonly onPrevious?: () => void;
  readonly onNext?: () => void;
  readonly trail: readonly DesignerOutlineRow[];
  readonly rail: ReactNode;
}

/** The bar alone handles Escape; the rail and details own their events. */
export function WorkflowDesignerDrillIn({
  workflowName,
  onBack,
  position,
  onPrevious,
  onNext,
  trail,
}: WorkflowDesignerDrillInProps): JSX.Element {
  return (
    <Surface
      variant="section"
      boundary="bottom"
      padding="compact-toolbar"
      className="col-start-3 row-start-1 min-w-0"
      onKeyDown={(event): void => {
        if (
          event.key !== 'Escape' ||
          event.defaultPrevented ||
          !(event.target instanceof Node) ||
          !event.currentTarget.contains(event.target)
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        onBack();
      }}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Button
          variant="ghost"
          size="compact"
          data-testid="workflow-designer-drill-in-back"
          onClick={onBack}
        >
          <BackIcon size="sm" aria-hidden="true" />
          All steps
        </Button>
        <span className={`min-w-0 flex-1 truncate ${REPLAY_BLOCK_CLASS}`}>
          {workflowName}
        </span>
        {position !== null ? (
          <div className="flex shrink-0 items-center gap-1">
            <Button
              variant="ghost"
              size="compact"
              aria-label="Previous step"
              data-testid="workflow-designer-drill-in-previous"
              disabled={onPrevious === undefined}
              onClick={onPrevious}
            >
              <ChevronLeftMediumIcon size="sm" aria-hidden="true" />
            </Button>
            <span data-testid="workflow-designer-drill-in-position">
              {position.index + 1} of {position.count}
            </span>
            <Button
              variant="ghost"
              size="compact"
              aria-label="Next step"
              data-testid="workflow-designer-drill-in-next"
              disabled={onNext === undefined}
              onClick={onNext}
            >
              <ChevronRightIcon size="sm" aria-hidden="true" />
            </Button>
          </div>
        ) : null}
      </div>
      {trail.length > 0 ? (
        <div
          data-testid="workflow-designer-drill-in-trail"
          className="flex min-w-0 flex-wrap items-center gap-1"
        >
          {trail.map(
            (row, index): JSX.Element => (
              <span
                key={row.id}
                className="inline-flex min-w-0 items-center gap-1"
              >
                {index > 0 ? (
                  <ChevronRightIcon size="sm" aria-hidden="true" />
                ) : null}
                <span className={`break-words ${REPLAY_BLOCK_CLASS}`}>
                  {row.label}
                </span>
              </span>
            ),
          )}
        </div>
      ) : null}
    </Surface>
  );
}

'use client';

import { type JSX, useId } from 'react';
import { Tooltip, Button } from '@canopy/ui-shared/components';
import { SparkleIcon } from '@canopy/ui-shared/icons/AppIcons';

export const EDIT_WITH_AI_LABEL = 'Edit with AI';
const EDIT_WITH_AI_UNAVAILABLE_TITLE = 'Edit with AI unavailable';

export type SkillEditWithAIState =
  | {
      available: true;
      onSelect: () => void;
      pending?: boolean;
    }
  | {
      available: false;
      reason: string;
    };

export interface SkillEditWithAIButtonProps {
  state: SkillEditWithAIState;
  dataTestId: string;
}

export function SkillEditWithAIButton({
  state,
  dataTestId,
}: SkillEditWithAIButtonProps): JSX.Element {
  const reasonId = useId();
  const pending = state.available && state.pending === true;
  const inert = !state.available || pending;
  const button = (
    <Button
      type="button"
      size="compact"
      onClick={() => {
        if (state.available && !pending) state.onSelect();
      }}
      aria-disabled={inert || undefined}
      aria-busy={pending || undefined}
      aria-describedby={state.available ? undefined : reasonId}
      data-testid={dataTestId}
    >
      <SparkleIcon size="sm" aria-hidden />
      {EDIT_WITH_AI_LABEL}
    </Button>
  );
  if (state.available) return button;
  return (
    <>
      <Tooltip
        label={EDIT_WITH_AI_UNAVAILABLE_TITLE}
        description={state.reason}
      >
        {button}
      </Tooltip>
      <span id={reasonId} className="sr-only">
        {state.reason}
      </span>
    </>
  );
}

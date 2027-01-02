'use client';

import type { JSX } from 'react';
import { PlanModeIcon } from '@canopy/ui-shared/icons';
import { ComposerHint } from '../../onboarding-tips/ComposerHint';
import type { PlanModeSuggestion } from './usePlanModeSuggestion';

export interface PlanModeHintProps {
  readonly hint: PlanModeSuggestion;
  readonly appearance?: 'drawer' | 'notice';
}

export function PlanModeHint({
  hint,
  appearance = 'drawer',
}: PlanModeHintProps): JSX.Element | null {
  if (!hint.visible) return null;
  return (
    <ComposerHint
      appearance={appearance}
      icon={<PlanModeIcon size="sm" aria-hidden="true" />}
      title="Plan first?"
      action={{
        label: 'Plan first',
        onClick: (): void => void hint.accept(),
        busy: hint.pending,
        testId: 'plan-mode-suggestion-accept',
      }}
      onDismiss={hint.dismiss}
      dismissAriaLabel="Dismiss plan mode suggestion"
      data-testid="plan-mode-suggestion"
    >
      This looks like a multi-step task. Plan mode works out the approach before
      making changes.
    </ComposerHint>
  );
}

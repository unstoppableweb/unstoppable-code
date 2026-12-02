'use client';

import type { JSX } from 'react';
import { withOrchestrationGuidance } from '@canopy/app-core/bots';
import { Button } from '@canopy/ui-shared/components';
import { BOT_SETTINGS_COPY } from '../bots/bots-copy';

export interface InsertOrchestrationGuidanceProps {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly disabled?: boolean;
  readonly testId: string;
}

/**
 * The default Bot's "Insert orchestration guidance" (BOTS-26): adds the
 * orchestration paragraphs new Bots start with to the instructions draft,
 * after the person's own text, which stays as it is. Paragraphs already
 * there are not added again; when all are there the action is off. The
 * draft is saved with the dialog's Save, as any other edit.
 */
export function InsertOrchestrationGuidance({
  value,
  onChange,
  disabled = false,
  testId,
}: InsertOrchestrationGuidanceProps): JSX.Element {
  const next = withOrchestrationGuidance(value);
  return (
    <div className="flex items-center justify-between gap-3">
      <p className="text-s fg-secondary">
        {BOT_SETTINGS_COPY.insertGuidanceHelp}
      </p>
      <Button
        variant="secondary"
        size="compact"
        disabled={disabled || next === value}
        onClick={(): void => onChange(next)}
        data-testid={testId}
      >
        {BOT_SETTINGS_COPY.insertGuidance}
      </Button>
    </div>
  );
}

'use client';

import { FormField, SettingsSelect } from '@canopy/ui-shared/components';
import { type JSX } from 'react';
import type { TelemetryTimeGranularity } from '@canopy/protocol/telemetry';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface UsageRangeOption {
  ms: number;
  label: string;
  granularity: TelemetryTimeGranularity;
}

export const USAGE_RANGE_OPTIONS: ReadonlyArray<UsageRangeOption> = [
  { ms: 7 * MS_PER_DAY, label: 'Last 7 days', granularity: 'day' },
  { ms: 30 * MS_PER_DAY, label: 'Last 30 days', granularity: 'day' },
  { ms: 90 * MS_PER_DAY, label: 'Last 90 days', granularity: 'week' },
];

export const DEFAULT_USAGE_RANGE_MS = 30 * MS_PER_DAY;

interface UsageRangeSelectProps {
  rangeMs: number;
  onChange: (ms: number) => void;
  testId?: string;
}

/** Range dropdown shared by the gated profile usage sections. */
export function UsageRangeSelect({
  rangeMs,
  onChange,
  testId,
}: UsageRangeSelectProps): JSX.Element {
  return (
    <FormField label="Range">
      {(control) => (
        <div className="relative inline-flex">
          <SettingsSelect
            {...control}
            value={String(rangeMs)}
            onValueChange={(value) => onChange(Number(value))}
            data-testid={testId}
            options={USAGE_RANGE_OPTIONS.map((option) => ({
              value: String(option.ms),
              label: option.label,
            }))}
          />
        </div>
      )}
    </FormField>
  );
}

'use client';

import type { FormEvent, JSX } from 'react';
import {
  Button,
  FormField,
  Heading,
  TextInput,
} from '@canopy/ui-shared/components';

export function DigestRequestIntro({
  testIdPrefix,
}: {
  readonly testIdPrefix: string;
}): JSX.Element {
  return (
    <>
      <Heading level={3} variant="title">
        Request a digest
      </Heading>
      <p
        className="pt-1 text-xs fg-secondary"
        data-testid={`${testIdPrefix}-digest-request-intro`}
      >
        Generate a one-off report covering any range of up to 90 days. A report
        ending today covers everything so far today (dates are UTC). Reports are
        billed to your AI Credits based on usage.
      </p>
    </>
  );
}

export interface DigestRequestFieldsProps {
  readonly testIdPrefix: string;
  readonly startDate: string;
  readonly endDate: string;
  readonly maxDate: string | null;
  readonly locked: boolean;
  readonly canSubmit: boolean;
  readonly submitting: boolean;
  readonly onStartDateChange: (value: string) => void;
  readonly onEndDateChange: (value: string) => void;
  readonly onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}

export function DigestRequestFields({
  testIdPrefix,
  startDate,
  endDate,
  maxDate,
  locked,
  canSubmit,
  submitting,
  onStartDateChange,
  onEndDateChange,
  onSubmit,
}: DigestRequestFieldsProps): JSX.Element {
  return (
    <form className="pt-4 flex flex-wrap items-end gap-3" onSubmit={onSubmit}>
      <FormField label="Start date">
        {(control) => (
          <TextInput
            {...control}
            density="settings"
            type="date"
            required
            value={startDate}
            max={maxDate ?? undefined}
            disabled={locked}
            data-testid={`${testIdPrefix}-digest-request-start`}
            onChange={(event) => onStartDateChange(event.target.value)}
          />
        )}
      </FormField>
      <FormField label="End date">
        {(control) => (
          <TextInput
            {...control}
            density="settings"
            type="date"
            required
            value={endDate}
            min={startDate || undefined}
            max={maxDate ?? undefined}
            disabled={locked}
            data-testid={`${testIdPrefix}-digest-request-end`}
            onChange={(event) => onEndDateChange(event.target.value)}
          />
        )}
      </FormField>
      <Button
        type="submit"
        size="compact"
        disabled={!canSubmit}
        loading={submitting}
        loadingLabel="Requesting…"
        loadingSpinnerOnly
        data-testid={`${testIdPrefix}-digest-request-submit`}
      >
        Request digest
      </Button>
    </form>
  );
}

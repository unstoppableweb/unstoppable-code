'use client';

import type { FormEvent, JSX } from 'react';
import {
  Button,
  FormField,
  Heading,
  TextInput,
} from '@canopy/ui-shared/components';

// The request form's display parts, apart from its requests, so the digests
// pages' loading skeletons draw the same heading, intro and fields.

/** The form's heading and what a request covers and costs. */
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
  /** Today in UTC, the last day a range may end; `null` before hydration. */
  readonly maxDate: string | null;
  /** The dates can't change: a request runs or there are no credits. */
  readonly locked: boolean;
  readonly canSubmit: boolean;
  readonly submitting: boolean;
  readonly onStartDateChange: (value: string) => void;
  readonly onEndDateChange: (value: string) => void;
  readonly onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}

/** The range's two dates and Request digest. */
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
            // The browser enforces the same rule the route re-checks: no end
            // past today, and never before the start.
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

'use client';

import { DigestRequestSurface } from '@canopy/ui-shared/components';

import {
  useCallback,
  useState,
  useSyncExternalStore,
  type FormEvent,
  type JSX,
} from 'react';
import {
  AI_CREDITS_PURCHASE_LABEL,
  Button,
  ErrorBanner,
} from '@canopy/ui-shared/components';
import {
  SettingsOperationError,
  type DigestRequestCredits,
} from '@canopy/protocol/settings';
import { useSettingsErrorCopy, type KnownSettingsError } from '../errors';
import { SettingsLink, useSettingsClient, useSettingsRouter } from '../host';
import { requestDigest, type DigestOwner } from './digest-api';
import {
  DigestRequestFields,
  DigestRequestIntro,
} from './digest-request-form-view';
import type { SettingsFailure } from '../errors';

export type { DigestRequestCredits };

export interface DigestRequestFormProps {
  owner: DigestOwner;
  testIdPrefix: string;
  credits: DigestRequestCredits;
}

const BILLING_HREF = '/account/billing';

function toUtcDateInput(value: Date): string {
  return value.toISOString().slice(0, 10);
}

function subscribeToClock(): () => void {
  return () => undefined;
}

function getMaxRequestableDate(): string | null {
  return toUtcDateInput(new Date());
}

const REQUEST_DIGEST_ACTION = 'request that digest';

const DIGEST_REQUEST_KNOWN_ERRORS: readonly KnownSettingsError[] = [
  {
    status: 400,
    copy: 'Choose a range of 90 days or less that ends today or earlier.',
  },
  {
    status: 429,
    copy: 'Too many recent digests failed or had no activity to report. Try again later.',
  },
  {
    status: 503,
    copy: 'Digest generation is temporarily unavailable. Try again later.',
  },
];

export function DigestRequestForm({
  owner,
  testIdPrefix,
  credits,
}: DigestRequestFormProps): JSX.Element | null {
  const client = useSettingsClient();
  const router = useSettingsRouter();
  const errorCopy = useSettingsErrorCopy('digests');
  const [available, setAvailable] = useState(true);
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<SettingsFailure | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const maxDate = useSyncExternalStore(
    subscribeToClock,
    getMaxRequestableDate,
    () => null,
  );
  const [rejectedAtFundingKey, setRejectedAtFundingKey] = useState<
    number | null
  >(null);

  const { spendable, fundingKey } = credits;
  const outOfCredits = !spendable || rejectedAtFundingKey === fundingKey;

  const handleSubmit = useCallback(
    async (event: FormEvent<HTMLFormElement>): Promise<void> => {
      event.preventDefault();
      if (submitting || outOfCredits) return;
      setSubmitting(true);
      setError(null);
      setNotice(null);
      let status: string;
      try {
        const result = await requestDigest(client, owner, {
          startDate,
          endDate,
        });
        status = result.status;
      } catch (error) {
        if (!(error instanceof SettingsOperationError)) {
          setError(
            errorCopy.actionFailure(error, { action: REQUEST_DIGEST_ACTION }),
          );
          return;
        }
        if (error.status === 404 || error.status === 403) {
          setAvailable(false);
          return;
        }
        if (error.status === 402) {
          setRejectedAtFundingKey(fundingKey);
          router.refresh();
          return;
        }
        if (error.code === 'invalid_response') {
          status = 'enqueued';
        } else {
          setError(
            errorCopy.actionFailure(error, {
              action: REQUEST_DIGEST_ACTION,
              known: DIGEST_REQUEST_KNOWN_ERRORS,
            }),
          );
          return;
        }
      } finally {
        setSubmitting(false);
      }
      if (status === 'already_exists') {
        setNotice('You already have a digest for that range.');
      } else {
        setNotice(
          'Digest requested. We’ll update this page automatically and email you when it’s ready.',
        );
      }
      router.refresh();
    },
    [
      client,
      endDate,
      errorCopy,
      owner,
      fundingKey,
      outOfCredits,
      router,
      startDate,
      submitting,
    ],
  );

  if (!available) return null;

  const canSubmit =
    !outOfCredits && startDate !== '' && endDate !== '' && !!maxDate;

  return (
    <DigestRequestSurface testId={`${testIdPrefix}-digest-request`}>
      <DigestRequestIntro testIdPrefix={testIdPrefix} />

      <ErrorBanner
        errorSource="digest-request-form"
        error={error?.copy}
        details={error?.details}
      />

      <DigestRequestFields
        testIdPrefix={testIdPrefix}
        startDate={startDate}
        endDate={endDate}
        maxDate={maxDate}
        locked={submitting || outOfCredits}
        canSubmit={canSubmit}
        submitting={submitting}
        onStartDateChange={setStartDate}
        onEndDateChange={setEndDate}
        onSubmit={handleSubmit}
      />

      {notice && (
        <div className="pt-3 flex flex-wrap items-center gap-3">
          <p
            className="text-xs fg-secondary"
            role="status"
            data-testid={`${testIdPrefix}-digest-request-notice`}
          >
            {notice}
          </p>
          <Button
            size="compact"
            data-testid={`${testIdPrefix}-digest-request-refresh`}
            onClick={() => router.refresh()}
          >
            Refresh
          </Button>
        </div>
      )}

      {outOfCredits && (
        <p
          className="pt-3 text-xs fg-secondary"
          data-testid={`${testIdPrefix}-digest-request-credits`}
        >
          You&rsquo;re out of AI Credits, so reports can&rsquo;t be generated
          right now.{' '}
          <SettingsLink
            href={BILLING_HREF}
            className="font-medium fg-accent hover:underline"
          >
            {AI_CREDITS_PURCHASE_LABEL}
          </SettingsLink>
          .
        </p>
      )}
    </DigestRequestSurface>
  );
}

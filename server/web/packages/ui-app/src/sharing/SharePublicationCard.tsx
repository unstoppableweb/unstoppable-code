'use client';

import { useState, type JSX, type ReactNode } from 'react';
import { Button } from '@canopy/ui-shared/primitives/Button';
import { Heading } from '@canopy/ui-shared/primitives/Heading';
import { Surface } from '@canopy/ui-shared/primitives/Surface';
import {
  CheckIcon,
  ChevronRightIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  WarningIcon,
} from '@canopy/ui-shared/icons/AppIcons';

export type SharePublicationStatus =
  | 'up-to-date'
  | 'unpublished'
  | 'published'
  | 'unknown'
  | 'failed';

export const SHARE_PUBLICATION_COPY = {
  heading: 'Version',
  upToDate: 'Up to date',
  shared: 'Shared',
  unpublished: 'You have unpublished changes',
  published: 'Update published',
  failed: 'Couldn’t publish your update',
  lastUpdated: (when: string): string => `Last updated ${when}`,
  stillHaveLast:
    'People with access still have the version you last published.',
  publishedNote: (noun: string): string =>
    `People who added this ${noun} see “Update available” and choose when to update.`,
  publishUpdate: 'Publish update',
  publishing: 'Publishing…',
  reviewHeading: 'What changed since you last published',
  steps: ['You edit', 'You publish', 'They review and update'],
  explainer: (noun: string): string =>
    `People who added this ${noun} see “Update available”. They review what changed and choose when to update.`,
  cancel: 'Cancel',
} as const;

const DATE_TIME = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

export function formatPublicationTime(iso: string): string | null {
  const time = Date.parse(iso);
  return Number.isNaN(time) ? null : DATE_TIME.format(time);
}

export interface SharePublicationCardProps {
  readonly testIdPrefix: string;
  readonly resourceNoun: string;
  readonly status: SharePublicationStatus;
  readonly versionLine: string;
  readonly error?: string;
  readonly publishable: boolean;
  readonly publishing: boolean;
  readonly publishDisabled: boolean;
  readonly onPublish: () => void;
  readonly changes?: ReactNode;
  readonly reviewKey: string | undefined;
}

function statusGlyph(status: SharePublicationStatus): JSX.Element {
  if (status === 'up-to-date' || status === 'published')
    return <CircleCheckIcon size="sm" aria-hidden className="fg-success" />;
  if (status === 'failed')
    return <WarningIcon size="sm" aria-hidden className="fg-destructive" />;
  if (status === 'unpublished')
    return <WarningIcon size="sm" aria-hidden className="fg-attention" />;
  return <CircleDashedIcon size="sm" aria-hidden className="fg-tertiary" />;
}

export function SharePublicationCard({
  testIdPrefix: p,
  resourceNoun,
  status,
  versionLine,
  error,
  publishable,
  publishing,
  publishDisabled,
  onPublish,
  changes,
  reviewKey,
}: SharePublicationCardProps): JSX.Element {
  const [reviewFor, setReviewFor] = useState<string | null>(null);
  const offersPublish =
    status === 'unpublished' ||
    status === 'unknown' ||
    (status === 'failed' && publishable);
  const reviewing =
    offersPublish &&
    !publishing &&
    reviewKey !== undefined &&
    reviewFor === reviewKey;
  const title =
    status === 'up-to-date'
      ? SHARE_PUBLICATION_COPY.upToDate
      : status === 'unpublished'
        ? SHARE_PUBLICATION_COPY.unpublished
        : status === 'published'
          ? SHARE_PUBLICATION_COPY.published
          : status === 'failed'
            ? SHARE_PUBLICATION_COPY.failed
            : SHARE_PUBLICATION_COPY.shared;
  const detail =
    status === 'unpublished'
      ? SHARE_PUBLICATION_COPY.stillHaveLast
      : status === 'published'
        ? SHARE_PUBLICATION_COPY.publishedNote(resourceNoun)
        : status === 'failed'
          ? `${error ?? ''} ${SHARE_PUBLICATION_COPY.stillHaveLast}`.trim()
          : versionLine;
  const prominent = status === 'unpublished' || status === 'failed';

  return (
    <section
      className="flex flex-col gap-2"
      aria-labelledby={`${p}-publication-heading`}
      data-testid={`${p}-publication`}
      data-status={status}
      data-unpublished={status === 'unpublished' ? 'true' : undefined}
    >
      <Heading level={3} variant="label" id={`${p}-publication-heading`}>
        {SHARE_PUBLICATION_COPY.heading}
      </Heading>
      <div className="flex items-start gap-3">
        <span className="flex size-7 shrink-0 items-center justify-center">
          {statusGlyph(status)}
        </span>
        <div className="flex min-w-0 flex-1 flex-col" role="status">
          <span
            className="text-s font-medium fg-primary"
            data-testid={`${p}-publication-title`}
          >
            {title}
          </span>
          <span
            className="text-xs text-pretty fg-tertiary"
            data-testid={`${p}-publication-detail`}
          >
            {detail}
          </span>
        </div>
        {offersPublish && !reviewing && (
          <Button
            type="button"
            variant={prominent ? 'primary' : 'ghost'}
            size="compact"
            loading={publishing}
            loadingLabel={SHARE_PUBLICATION_COPY.publishing}
            disabled={publishDisabled}
            data-testid={`${p}-publish-update`}
            onClick={(): void => {
              if (reviewKey !== undefined) setReviewFor(reviewKey);
            }}
          >
            {SHARE_PUBLICATION_COPY.publishUpdate}
          </Button>
        )}
      </div>
      {reviewing && (
        <Surface
          variant="well"
          padding="compact"
          gap="block"
          data-testid={`${p}-publish-review`}
        >
          <Heading level={4} variant="label">
            {SHARE_PUBLICATION_COPY.reviewHeading}
          </Heading>
          {changes}
          <ol
            className="flex flex-wrap items-center gap-1.5 text-xs fg-secondary"
            data-testid={`${p}-publish-steps`}
          >
            {SHARE_PUBLICATION_COPY.steps.map((step, index) => (
              <li key={step} className="flex items-center gap-1.5">
                {index > 0 && (
                  <ChevronRightIcon
                    size="xs"
                    aria-hidden
                    className="fg-tertiary"
                  />
                )}
                {index === 0 && (
                  <CheckIcon size="xs" aria-hidden className="fg-success" />
                )}
                {step}
              </li>
            ))}
          </ol>
          <p className="text-xs text-pretty fg-tertiary">
            {SHARE_PUBLICATION_COPY.explainer(resourceNoun)}
          </p>
          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              size="compact"
              data-testid={`${p}-publish-cancel`}
              onClick={(): void => setReviewFor(null)}
            >
              {SHARE_PUBLICATION_COPY.cancel}
            </Button>
            <Button
              type="button"
              variant="primary"
              size="compact"
              disabled={publishDisabled}
              data-testid={`${p}-publish-confirm`}
              onClick={(): void => {
                setReviewFor(null);
                onPublish();
              }}
            >
              {SHARE_PUBLICATION_COPY.publishUpdate}
            </Button>
          </div>
        </Surface>
      )}
    </section>
  );
}

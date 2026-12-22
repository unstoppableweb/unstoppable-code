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

/**
 * Where a shared copy stands against the resource as it is now
 * (CAN-10655). `unknown`: the host can't tell whether there are edits to
 * publish (its cloud copy couldn't be read).
 */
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

/** "Dec 18, 3:40 PM"; unparseable input reads as no date. */
export function formatPublicationTime(iso: string): string | null {
  const time = Date.parse(iso);
  return Number.isNaN(time) ? null : DATE_TIME.format(time);
}

export interface SharePublicationCardProps {
  readonly testIdPrefix: string;
  readonly resourceNoun: string;
  readonly status: SharePublicationStatus;
  /**
   * The line under the status when it has no sentence of its own (up to
   * date, unknown): the version date as the dialog already words it.
   */
  readonly versionLine: string;
  /** Why the last Publish update was refused, for `failed`. */
  readonly error?: string;
  /**
   * For `failed`: whether there still is something to publish (the host's
   * answer). A refusal read back as up to date shows no Publish update.
   */
  readonly publishable: boolean;
  readonly publishing: boolean;
  /** Rule U′: Publish update only after a successful check of the share. */
  readonly publishDisabled: boolean;
  readonly onPublish: () => void;
  /** What changed since the published version, shown only in the review. */
  readonly changes?: ReactNode;
  /**
   * The review the dialog shows (its review and content revisions). An open
   * review counts only while this is unchanged and defined, so Publish
   * update never confirms a diff that is no longer the one shown.
   */
  readonly reviewKey: string | undefined;
}

/** The status row's glyph: done, attention, refused or unknown. */
function statusGlyph(status: SharePublicationStatus): JSX.Element {
  if (status === 'up-to-date' || status === 'published')
    return <CircleCheckIcon size="sm" aria-hidden className="fg-success" />;
  if (status === 'failed')
    return <WarningIcon size="sm" aria-hidden className="fg-destructive" />;
  if (status === 'unpublished')
    return <WarningIcon size="sm" aria-hidden className="fg-attention" />;
  return <CircleDashedIcon size="sm" aria-hidden className="fg-tertiary" />;
}

/**
 * The shared copy's version, in one row: up to date, unpublished changes
 * with Publish update, publishing, published or a refused publish. Publish
 * update first opens a review of what changed and how people get it; the
 * review's own Publish update sends it. Nothing here decides whether there
 * is something to publish: that is the host's answer, passed as `status`.
 */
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
  // Read-time check: a newer review (edits, another account, a refreshed
  // cloud copy) or a finished publish closes it.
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

'use client';

import { ControlButton } from '@canopy/ui-shared/components';
import { SummaryHighlightMark } from '@canopy/ui-shared/components';
import { useState, type JSX } from 'react';
import { WORKTREE_UNIT_LABEL } from '@canopy/protocol';
import {
  Stack,
  Button,
  DialogModal,
  RefreshSpinner,
  Heading,
} from '@canopy/ui-shared/components';
import { formatRelativeTime } from '@canopy/ui-shared/lib';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import {
  ActivityCardShowMore,
  ActivityCardText,
  Surface,
  useInActivityCard,
} from '@canopy/ui-shared/components';

export interface SummarySectionBodyRepo {
  readonly name: string;
  readonly description: string;
}

export interface SummarySectionBodySummary {
  readonly title: string;
  readonly description: string;
  readonly highlights?: readonly string[];
  readonly repos?: readonly SummarySectionBodyRepo[];
  readonly generatedAt?: string;
  readonly lastFullRefreshAt?: string;
}

export interface SummarySectionBodyProps {
  readonly summary?: SummarySectionBodySummary;
  readonly generating: boolean;
  readonly refreshEnabled: boolean;
  readonly onRefresh?: () => void;
}

export function SummarySectionBody({
  summary,
  generating,
  refreshEnabled,
  onRefresh,
}: SummarySectionBodyProps): JSX.Element {
  const [detailOpen, setDetailOpen] = useState(false);
  const inCard = useInActivityCard();

  if (!summary) {
    return <></>;
  }

  return (
    <>
      {inCard ? (
        <>
          <ActivityCardText title={summary.title}>
            <p className={`${REPLAY_BLOCK_CLASS} line-clamp-3 wrap-anywhere`}>
              {summary.description}
            </p>
          </ActivityCardText>
          <ActivityCardShowMore
            onClick={(): void => setDetailOpen(true)}
            testId="summary-details-link"
          >
            Show more
          </ActivityCardShowMore>
        </>
      ) : (
        <ControlButton
          onClick={(): void => setDetailOpen(true)}
          presentation="summary-preview-open"
        >
          <div className="flex min-w-0 flex-col gap-1 wrap-anywhere">
            <div className="text-s font-semibold fg-primary">
              {summary.title}
            </div>
            <p
              className={`${REPLAY_BLOCK_CLASS} line-clamp-6 text-xs leading-5 fg-primary/70`}
            >
              {summary.description}
            </p>
          </div>
          <span
            className="self-start text-xs fg-accent transition-colors hover:fg-accent/80"
            data-testid="summary-details-link"
          >
            View more details
          </span>
        </ControlButton>
      )}

      {detailOpen ? (
        <DialogModal
          onClose={(): void => setDetailOpen(false)}
          title={`${WORKTREE_UNIT_LABEL} Summary`}
          maxWidth="lg"
        >
          <div
            className="grid grid-cols-1 content-start overflow-y-auto gap-5"
            data-testid="summary-detail-modal"
          >
            <div className="flex items-start justify-between gap-4">
              <Stack gap="tight">
                <Heading level={3} variant="section">
                  {summary.title}
                </Heading>
                <p className="text-s fg-secondary">
                  Last updated {formatRelativeTime(summary.generatedAt)}
                  {summary.lastFullRefreshAt !== undefined
                    ? ` · Full refresh ${formatRelativeTime(summary.lastFullRefreshAt)}`
                    : null}
                </p>
              </Stack>
              {refreshEnabled && onRefresh ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="compact"
                  onClick={onRefresh}
                  disabled={generating}
                >
                  <RefreshSpinner spinning={generating} tone="accent" />
                  {generating ? 'Refreshing…' : 'Refresh'}
                </Button>
              ) : null}
            </div>

            <p
              className={`${REPLAY_BLOCK_CLASS} text-s leading-6 fg-primary/90`}
            >
              {summary.description}
            </p>

            {summary.highlights !== undefined ? (
              <Stack gap="item">
                <Heading level={4} variant="label">
                  Highlights
                </Heading>
                <div className={`${REPLAY_BLOCK_CLASS} flex flex-col gap-2`}>
                  {summary.highlights.map((highlight, index) => (
                    <Surface
                      variant="subtle"
                      padding="compact"
                      key={`highlight-${index}`}
                    >
                      <div className="flex items-start gap-3">
                        <SummaryHighlightMark />
                        <p className="text-s leading-6 fg-primary/90">
                          {highlight}
                        </p>
                      </div>
                    </Surface>
                  ))}
                </div>
              </Stack>
            ) : null}

            {summary.repos && summary.repos.length > 0 ? (
              <Stack gap="item">
                <Heading level={4} variant="label">
                  Repository summaries
                </Heading>
                <Stack gap="inline">
                  {summary.repos.map((repo) => (
                    <Surface
                      key={repo.name}
                      variant="subtle"
                      padding="compact"
                      gap="tight"
                    >
                      <Heading level={5} variant="title">
                        {repo.name}
                      </Heading>
                      <p
                        className={`${REPLAY_BLOCK_CLASS} text-s leading-6 fg-primary/80`}
                      >
                        {repo.description}
                      </p>
                    </Surface>
                  ))}
                </Stack>
              </Stack>
            ) : null}
          </div>
        </DialogModal>
      ) : null}
    </>
  );
}

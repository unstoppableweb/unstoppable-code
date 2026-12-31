'use client';

import type { JSX, ReactNode } from 'react';
import type { CanopyCapabilities } from '@canopy/app-core';
import { PageColumn, PageHeader, Stack } from '@canopy/ui-shared/components';
import { LedgerFeed, type LedgerFeedProps } from './LedgerFeed';
import {
  LEDGER_FEED_TITLE,
  LEDGER_FEED_SUBTITLE,
  LEDGER_FEED_SECTIONS_SUBTITLE,
} from './page-labels';
export {
  LEDGER_FEED_TITLE,
  LEDGER_FEED_SUBTITLE,
  LEDGER_FEED_SECTIONS_SUBTITLE,
} from './page-labels';

export function LedgerFeedHeading({
  className,
  inset,
  subtitle = LEDGER_FEED_SUBTITLE,
}: {
  readonly className?: string;
  readonly inset?: 'page' | 'none';
  readonly subtitle?: string;
}): JSX.Element {
  return (
    <PageHeader
      title={LEDGER_FEED_TITLE}
      description={subtitle}
      inset={inset}
      className={className}
    />
  );
}

export interface LedgerFeedPageProps extends LedgerFeedProps {
  readonly capabilities: Pick<CanopyCapabilities, 'ledgerFeed' | 'ledgerLocal'>;
  readonly headingInset?: 'page' | 'none';
  readonly sections?: (heading: JSX.Element) => JSX.Element;
  readonly notice?: ReactNode;
}

export function LedgerFeedPage({
  capabilities,
  headingInset,
  sections,
  notice,
  local,
  ...feed
}: LedgerFeedPageProps): JSX.Element | null {
  if (capabilities.ledgerFeed !== true) return null;
  if (capabilities.ledgerLocal === true && sections !== undefined) {
    return sections(
      <LedgerFeedHeading
        inset={headingInset}
        subtitle={LEDGER_FEED_SECTIONS_SUBTITLE}
      />,
    );
  }
  return (
    <PageColumn
      width="wide"
      className="min-h-0 flex-1"
      data-testid="ledger-feed-page-column"
    >
      <Stack gap="group" className="min-h-0 flex-1">
        <LedgerFeedHeading inset={headingInset} />
        {notice}
        <div className="flex min-h-0 flex-1 flex-col">
          <LedgerFeed
            {...feed}
            {...(capabilities.ledgerLocal === true && local !== undefined
              ? { local }
              : {})}
          />
        </div>
      </Stack>
    </PageColumn>
  );
}

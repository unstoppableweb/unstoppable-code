'use client';

import type { JSX } from 'react';
import {
  Button,
  DelayedLoadingPlaceholder,
  InlineMeasuredSkeleton,
  SKELETON_KEEP,
  SettingsRowsGroup,
  SettingsRowsRow,
  SettingsRowsSection,
  Skeleton,
} from '@canopy/ui-shared/components';

// The GitHub account row before the connection's first read answers: its
// label as itself, a sample status line where the state goes and a sample
// action where the actions go, so the row keeps its loaded shape.

const noop = (): void => undefined;

const SAMPLE_STATUS = 'Linked as octocat.';

/** The account row's actions, as `AccountActions` lays them out. */
function SampleActions(): JSX.Element {
  return (
    <div className="flex items-center gap-2">
      <Button variant="secondary" size="compact" onClick={noop}>
        Unlink
      </Button>
    </div>
  );
}

/** The account row's status line while the first read runs. */
export function GitHubAccountStatusLoading(): JSX.Element {
  return (
    <DelayedLoadingPlaceholder>
      <Skeleton
        loading
        label="Loading GitHub connection"
        testId="github-cloud-loading-skeleton"
      >
        <span>{SAMPLE_STATUS}</span>
      </Skeleton>
    </DelayedLoadingPlaceholder>
  );
}

/** The account row's actions while the first read runs. */
export function GitHubAccountActionsLoading(): JSX.Element {
  return (
    <DelayedLoadingPlaceholder>
      <InlineMeasuredSkeleton>
        <SampleActions />
      </InlineMeasuredSkeleton>
    </DelayedLoadingPlaceholder>
  );
}

/**
 * The Git page's GitHub in the cloud section before the page loads: the card's account
 * row. The app install and review approval rows depend on the connection's
 * state, so they are left out.
 */
export function GitHubAccountsSectionSkeleton(): JSX.Element {
  return (
    <SettingsRowsSection title="GitHub in the cloud">
      <Skeleton loading label="Loading GitHub connection">
        <section aria-label="GitHub">
          <SettingsRowsGroup>
            <SettingsRowsRow
              label={<span {...SKELETON_KEEP}>GitHub account</span>}
              description={SAMPLE_STATUS}
              control={<SampleActions />}
            />
          </SettingsRowsGroup>
        </section>
      </Skeleton>
    </SettingsRowsSection>
  );
}

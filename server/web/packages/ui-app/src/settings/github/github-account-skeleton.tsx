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

const noop = (): void => undefined;

const SAMPLE_STATUS = 'Linked as octocat.';

function SampleActions(): JSX.Element {
  return (
    <div className="flex items-center gap-2">
      <Button variant="secondary" size="compact" onClick={noop}>
        Unlink
      </Button>
    </div>
  );
}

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

export function GitHubAccountActionsLoading(): JSX.Element {
  return (
    <DelayedLoadingPlaceholder>
      <InlineMeasuredSkeleton>
        <SampleActions />
      </InlineMeasuredSkeleton>
    </DelayedLoadingPlaceholder>
  );
}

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

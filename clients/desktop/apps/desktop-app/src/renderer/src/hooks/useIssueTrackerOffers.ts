import { useMemo } from 'react';
import type { IssueTrackerProviderDescriptor } from '@canopy/protocol/issue-trackers';
import {
  issueTrackerOffers,
  type IssueTrackerOffer,
} from '@canopy/ui-app/issue-trackers';
import { useJiraEnabled } from '@/lib/offeredIssueTrackers';

export { useJiraEnabled };

export function useIssueTrackerOffers(
  providers?: readonly IssueTrackerProviderDescriptor[],
): readonly IssueTrackerOffer[] {
  const enabled = useJiraEnabled();
  return useMemo(
    () => issueTrackerOffers(enabled, providers),
    [enabled, providers],
  );
}

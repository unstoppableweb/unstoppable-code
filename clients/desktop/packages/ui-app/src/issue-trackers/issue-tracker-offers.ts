import {
  ISSUE_TRACKER_PROVIDERS,
  type IssueTrackerProviderDescriptor,
} from '@canopy/protocol/issue-trackers';
import type { IssueTrackerOffer } from './IssueTrackerChoiceRow';

export const NO_ISSUE_TRACKER_OFFERS: readonly IssueTrackerOffer[] = [];

export function issueTrackerOffers(
  enabled: boolean,
  providers: readonly IssueTrackerProviderDescriptor[] = ISSUE_TRACKER_PROVIDERS,
): readonly IssueTrackerOffer[] {
  return enabled && providers.length > 1
    ? providers.map((provider) => ({ provider, site: null }))
    : NO_ISSUE_TRACKER_OFFERS;
}

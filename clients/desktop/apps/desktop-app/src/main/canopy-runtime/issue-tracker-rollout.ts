import {
  JIRA_ISSUE_TRACKER_PROVIDER_ID,
  LINEAR_ISSUE_TRACKER_PROVIDER_ID,
} from '@canopy/protocol/canopy-core';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { getFeatureFlagService } from '../feature-flags';

export const RUN_ISSUE_TRACKER_IDS = [
  LINEAR_ISSUE_TRACKER_PROVIDER_ID,
  JIRA_ISSUE_TRACKER_PROVIDER_ID,
] as const;

export type RunIssueTrackerId = (typeof RUN_ISSUE_TRACKER_IDS)[number];

export function isIssueTrackerOffered(providerId: string): boolean {
  return (
    providerId !== JIRA_ISSUE_TRACKER_PROVIDER_ID ||
    getFeatureFlagService().isEnabled(
      CLIENT_FEATURE_FLAGS.canopyDesktopIssueTrackerJira.key,
    )
  );
}

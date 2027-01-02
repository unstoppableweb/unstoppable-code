import { useMemo } from 'react';
import {
  issueTrackerLabel,
  issueTrackerProvider,
  JIRA_ISSUE_TRACKER,
  LINEAR_ISSUE_TRACKER,
  type IssueTrackerProviderDescriptor,
} from '@canopy/protocol/issue-trackers';
import {
  useIsProjectIssueTrackerPending,
  useProjectIssueTracker,
} from '@/lib/projectIssueTracker';
import { useJiraEnabled, useJiraSites } from '@/lib/offeredIssueTrackers';
import { useLinearAvailability } from './useLinearStatus';

export interface IssueTrackerProviderAvailability {
  readonly provider: IssueTrackerProviderDescriptor;
  readonly available: boolean;
  readonly statusPending: boolean;
  readonly tokenLoaded: boolean;
  readonly tokenPresent: boolean;
}

export interface IssueTrackerAvailability {
  readonly providers: readonly IssueTrackerProviderAvailability[];
  readonly connected: readonly IssueTrackerProviderDescriptor[];
  readonly openable: readonly IssueTrackerProviderDescriptor[];
  readonly available: boolean;
  readonly loaded: boolean;
  readonly needsConnection: IssueTrackerProviderDescriptor | null;
}

export function issueTrackerAvailabilityFor(
  providers: readonly IssueTrackerProviderAvailability[],
  chosenProviderId: string | null,
): IssueTrackerAvailability {
  const inEffect =
    chosenProviderId === null
      ? providers
      : providers.filter((entry) => entry.provider.id === chosenProviderId);
  const listed =
    chosenProviderId !== null && inEffect.length === 0
      ? [unknownProviderAvailability(chosenProviderId)]
      : inEffect;
  const connected = listed
    .filter((entry) => entry.available)
    .map((entry) => entry.provider);
  const loaded = listed.every((entry) => entry.tokenLoaded);
  const [chosen] = listed;
  return {
    providers: listed,
    connected,
    openable: providers
      .filter((entry) => entry.available)
      .map((entry) => entry.provider),
    available: connected.length > 0,
    loaded,
    needsConnection:
      chosenProviderId !== null &&
      chosen !== undefined &&
      loaded &&
      !chosen.available &&
      !chosen.statusPending
        ? chosen.provider
        : null,
  };
}

function unknownProviderAvailability(
  providerId: string,
): IssueTrackerProviderAvailability {
  return {
    provider: issueTrackerProvider(providerId) ?? {
      id: providerId,
      label: issueTrackerLabel(providerId),
      ticketNoun: 'issue',
    },
    available: false,
    statusPending: false,
    tokenLoaded: true,
    tokenPresent: false,
  };
}

export function useIssueTrackerAvailability(
  projectId: string | null,
): IssueTrackerAvailability {
  const linear = useLinearAvailability();
  const jiraEnabled = useJiraEnabled();
  const jira = useJiraSites();
  const chosenProviderId =
    useProjectIssueTracker(projectId)?.providerId ?? null;
  const choicePending = useIsProjectIssueTrackerPending(projectId);
  const statusPending = linear.tokenPresent && linear.status === null;
  const areJiraSitesUnknown =
    jira.status === 'failed' && jira.sites.length === 0;
  return useMemo((): IssueTrackerAvailability => {
    const availability = issueTrackerAvailabilityFor(
      [
        {
          provider: LINEAR_ISSUE_TRACKER,
          available: linear.available,
          statusPending,
          tokenLoaded: linear.tokenLoaded,
          tokenPresent: linear.tokenPresent,
        },
        ...(jiraEnabled
          ? [
              {
                provider: JIRA_ISSUE_TRACKER,
                available:
                  areJiraSitesUnknown ||
                  jira.sites.some(({ state }) => state !== 'reconnect'),
                statusPending: false,
                tokenLoaded: jira.status !== 'idle',
                tokenPresent: jira.sites.length > 0,
              },
            ]
          : []),
      ],
      chosenProviderId,
    );
    return choicePending ? { ...availability, loaded: false } : availability;
  }, [
    linear.available,
    statusPending,
    linear.tokenLoaded,
    linear.tokenPresent,
    jiraEnabled,
    jira,
    areJiraSitesUnknown,
    chosenProviderId,
    choicePending,
  ]);
}

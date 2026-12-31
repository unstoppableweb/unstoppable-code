import type { IssueTrackerProviderDescriptor } from '@canopy/protocol/issue-trackers';

export interface IssueTrackerCopy {
  readonly testIdPrefix: string;
  readonly title: string;
  readonly ticketsLabel: string;
  readonly searchPrompt: string;
  readonly searchLabel: string;
  readonly noMatches: string;
  readonly searching: string;
  readonly searchPlaceholder: string;
  readonly searchUnavailable: string;
  readonly rowLabel: string;
  readonly issuesPlaceholder: string;
  readonly requiresKey: string;
  readonly connect: string;
  readonly connectReason: string;
}

export function issueTrackerCopy(
  providers: readonly IssueTrackerProviderDescriptor[],
): IssueTrackerCopy {
  const [only] = providers;
  if (providers.length === 1 && only) {
    return {
      testIdPrefix: `${only.id}-${only.ticketNoun}`,
      title: `Attach ${only.label} ${only.ticketNoun}`,
      ticketsLabel: `${only.label} ${only.ticketNoun}s`,
      searchPrompt: `Search ${only.label} ${only.ticketNoun}s by id or title`,
      searchLabel: `Search ${only.label} ${only.ticketNoun}s`,
      noMatches: `No matching ${only.ticketNoun}s`,
      searching: `Searching ${only.label}`,
      searchPlaceholder: `Search ${only.label} by id or title…`,
      searchUnavailable: `Unable to search ${only.label} right now.`,
      rowLabel: only.label,
      issuesPlaceholder: `Search ${only.label} issues…`,
      requiresKey: `${only.label} tasks require an ${only.credentialNoun ?? 'API key'}.`,
      connect: `Connect ${only.label}`,
      connectReason: `This project uses ${only.label}. Connect your account to search its ${only.ticketNoun}s.`,
    };
  }
  return {
    testIdPrefix: 'issue',
    title: 'Attach an issue',
    ticketsLabel: 'Issues',
    searchPrompt: 'Search issues by id or title',
    searchLabel: 'Search issues',
    noMatches: 'No matching issues',
    searching: 'Searching issues',
    searchPlaceholder: 'Search issues by id or title…',
    searchUnavailable: 'Unable to search issues right now.',
    rowLabel: 'Issues',
    issuesPlaceholder: 'Search issues…',
    requiresKey: 'Connect an issue tracker to start from an issue.',
    connect: 'Connect an issue tracker',
    connectReason: 'Connect an issue tracker to search its issues.',
  };
}

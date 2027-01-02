import {
  IPC_CHANNELS,
  type LinearTicketSearchResult,
} from '@canopy/desktop-shared/types';
import {
  isKnownIssueTrackerProviderId,
  ISSUE_TRACKER_SEARCH_FAILURE_REASONS,
  issueTrackerLabel,
  LEGACY_LINEAR_SEARCH_FAILURE_TEXT,
  LINEAR_ISSUE_TRACKER,
  compactIssueLinkQuery,
  parseIssueTrackerLink,
  type KnownIssueTrackerProviderId,
  type IssueTrackerIssueLink,
  type IssueTrackerIssueSummary,
  type IssueTrackerProviderDescriptor,
  type IssueTrackerSearchFailure,
  type IssueTrackerSearchResponse,
} from '@canopy/protocol/issue-trackers';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { toAppError } from '@canopy/protocol/app-errors';
import { isChannelUnavailableRejection } from '@canopy/protocol/remote-control';
import { extractIpcErrorMessage } from '@/lib/errors';
import {
  openJiraSettings,
  openLinearSettings,
} from '@/lib/navigation/settings-destinations';
import { parseOfferedIssueTrackerLink } from '@/lib/offeredIssueTrackers';

function otherTrackerLinkOf(value: string): IssueTrackerIssueLink | null {
  const link = parseOfferedIssueTrackerLink(value);
  return link?.providerId === LINEAR_ISSUE_TRACKER.id ? null : link;
}

function fromLegacyLinearResult(
  ticket: LinearTicketSearchResult,
): IssueTrackerIssueSummary {
  return {
    providerId: LINEAR_ISSUE_TRACKER.id,
    id: ticket.id,
    identifier: ticket.identifier,
    title: ticket.title,
    description: ticket.description,
    url: ticket.url,
    priority: ticket.priority,
    priorityLabel: ticket.priorityLabel,
    branchName: ticket.branchName,
    ...(ticket.attachments ? { attachments: ticket.attachments } : {}),
    ...(ticket.attachmentsComplete === undefined
      ? {}
      : { attachmentsComplete: ticket.attachmentsComplete }),
  };
}

function legacyLinearFailure(
  error: unknown,
  code: string | undefined,
): IssueTrackerSearchFailure {
  if (code === 'external.rate_limited')
    return { providerId: LINEAR_ISSUE_TRACKER.id, reason: 'rate-limited' };
  const message = extractIpcErrorMessage(error);
  const reason =
    ISSUE_TRACKER_SEARCH_FAILURE_REASONS.find((candidate) =>
      message.includes(LEGACY_LINEAR_SEARCH_FAILURE_TEXT[candidate]),
    ) ?? 'unreachable';
  return { providerId: LINEAR_ISSUE_TRACKER.id, reason };
}

async function searchLegacyLinearIssues(
  query: string,
): Promise<IssueTrackerSearchResponse> {
  try {
    const tickets = await window.api.searchLinearIssues(query);
    return { issues: tickets.map(fromLegacyLinearResult), failures: [] };
  } catch (error) {
    const appError = toAppError(resolveClientAppError(error));
    return {
      issues: [],
      failures: [legacyLinearFailure(error, appError?.code)],
    };
  }
}

export async function searchIssueTrackers(
  query: string,
  projectId?: string | null,
  providerId?: string,
): Promise<IssueTrackerSearchResponse> {
  const link = otherTrackerLinkOf(query);
  const trackerId = link?.providerId ?? providerId;
  try {
    return await window.api.searchIssueTrackerIssues({
      query: link ? compactIssueLinkQuery(query) : query,
      ...(projectId ? { projectId } : {}),
      ...(trackerId ? { providerId: trackerId } : {}),
    });
  } catch (error) {
    if (
      !isChannelUnavailableRejection(
        error,
        IPC_CHANNELS.issueTrackerSearchIssues,
      )
    )
      throw error;
    return searchLegacyLinearIssues(query);
  }
}

export async function searchProjectIssueTrackers(
  query: string,
  options: {
    readonly projectId: string | null;
    readonly providerId?: string;
    readonly trackerCount: number;
  },
): Promise<IssueTrackerSearchResponse> {
  const { issues, failures } = await searchIssueTrackers(
    query,
    options.projectId,
    options.providerId,
  );
  const unanswered = failures.filter(
    ({ reason }) => reason !== 'not-connected',
  );
  if (unanswered.length > 0) return { issues, failures: unanswered };
  const isOneTrackerAsked =
    options.providerId !== undefined ||
    parseOfferedIssueTrackerLink(query) !== null;
  return failures.length < (isOneTrackerAsked ? 1 : options.trackerCount)
    ? { issues, failures: [] }
    : { issues, failures };
}

export function issueTrackerProviderOfLink(
  link: IssueTrackerIssueLink | null,
  query: string,
): string | undefined {
  const pasted = parseOfferedIssueTrackerLink(query);
  if (pasted) return pasted.providerId;
  return link?.identifier === query.toUpperCase() ? link.providerId : undefined;
}

export function heldIssueTrackerLink(
  held: IssueTrackerIssueLink | null,
  value: string,
): IssueTrackerIssueLink | null {
  const pasted = parseOfferedIssueTrackerLink(value);
  if (pasted) return pasted;
  return issueTrackerProviderOfLink(held, value.trim()) === undefined
    ? null
    : held;
}

export function isLinkIntoTrackers(
  value: string,
  trackers: readonly IssueTrackerProviderDescriptor[],
): boolean {
  const link = parseOfferedIssueTrackerLink(value);
  return trackers.some((tracker) => tracker.id === link?.providerId);
}

export function issueSite(
  issue: Pick<IssueTrackerIssueSummary, 'url'>,
): string | null {
  return parseIssueTrackerLink(issue.url)?.site ?? null;
}

export interface WantedIssue {
  readonly id?: string;
  readonly site?: string | null;
  readonly onlySite?: boolean;
}

export type IssueMatch =
  | { status: 'none' }
  | { status: 'one'; issue: IssueTrackerIssueSummary }
  | { status: 'several'; issues: readonly IssueTrackerIssueSummary[] };

export function matchIssue(
  candidates: readonly IssueTrackerIssueSummary[],
  wanted: WantedIssue = {},
): IssueMatch {
  const issues = [
    ...new Map(
      candidates.map((issue) => [
        JSON.stringify([issue.providerId, issue.id]),
        issue,
      ]),
    ).values(),
  ].filter(
    (issue) =>
      !wanted.onlySite || [null, wanted.site].includes(issueSite(issue)),
  );
  if (issues.length === 0) return { status: 'none' };
  if (issues.length === 1) return { status: 'one', issue: issues[0] };
  const known = issues.filter((issue) => issue.id === wanted.id);
  const onSite = issues.filter(
    (issue) => wanted.site != null && issueSite(issue) === wanted.site,
  );
  for (const narrowed of [known, onSite])
    if (narrowed.length === 1) return { status: 'one', issue: narrowed[0] };
  return { status: 'several', issues };
}

export function severalIssuesMessage(
  identifier: string,
  issues: readonly IssueTrackerIssueSummary[],
): string {
  const places = issues.map(
    (issue) =>
      `${issueTrackerLabel(issue.providerId)} (${issueSite(issue) ?? issue.url})`,
  );
  return `${identifier} is a different issue in ${places.join(' and ')}. Use the issue’s link to choose one.`;
}

export type IssueLookupResult =
  | { status: 'found'; issue: IssueTrackerIssueSummary }
  | { status: 'ambiguous'; providerIds: readonly string[] }
  | { status: 'several'; issues: readonly IssueTrackerIssueSummary[] }
  | {
      status: 'unchecked';
      foundIn: string;
      failure: IssueTrackerSearchFailure;
    }
  | { status: 'failed'; failure: IssueTrackerSearchFailure }
  | { status: 'missing' };

export function isIssueNamed(
  issue: IssueTrackerIssueSummary,
  identifier: string,
): boolean {
  const wanted = identifier.toUpperCase();
  return (
    issue.identifier.toUpperCase() === wanted ||
    issue.movedFrom?.toUpperCase() === wanted
  );
}

export async function findIssueByIdentifier(
  identifier: string,
  options: {
    projectId: string | null;
    providerId?: string;
    trackerCount: number;
    site?: string;
    link?: string;
  },
): Promise<IssueLookupResult> {
  const response = await searchProjectIssueTrackers(
    options.link ?? identifier,
    options,
  );
  const matches = response.issues.filter(
    (candidate) =>
      isIssueNamed(candidate, identifier) &&
      (options.providerId === undefined ||
        candidate.providerId === options.providerId),
  );
  const providerIds = [...new Set(matches.map((match) => match.providerId))];
  if (providerIds.length > 1) return { status: 'ambiguous', providerIds };
  const match = matchIssue(matches, { site: options.site });
  if (match.status === 'several')
    return { status: 'several', issues: match.issues };
  if (match.status === 'one') {
    const { issue } = match;
    const unchecked =
      options.providerId === undefined
        ? response.failures.find(
            (candidate) =>
              candidate.providerId !== issue.providerId &&
              candidate.reason !== 'not-connected',
          )
        : undefined;
    return unchecked
      ? { status: 'unchecked', foundIn: issue.providerId, failure: unchecked }
      : { status: 'found', issue };
  }
  const failure = response.failures.find(
    (candidate) =>
      options.providerId === undefined ||
      candidate.providerId === options.providerId,
  );
  return failure ? { status: 'failed', failure } : { status: 'missing' };
}

export function connectIssueTrackerLabel(providerId: string): string {
  return `Connect ${issueTrackerLabel(providerId)}`;
}

export function issueTrackerSettingsLocation(providerId: string): string {
  return `Settings → ${issueTrackerLabel(providerId)}`;
}

export function issueTrackerSettingsLocations(
  providers: readonly IssueTrackerProviderDescriptor[],
): string {
  return `Settings → ${providers.map(({ label }) => label).join(' or ')}`;
}

const ISSUE_TRACKER_SETTINGS_OPENERS: Readonly<
  Record<KnownIssueTrackerProviderId, () => void>
> = {
  linear: openLinearSettings,
  jira: openJiraSettings,
};

export function openIssueTrackerSettings(providerId: string): void {
  if (isKnownIssueTrackerProviderId(providerId))
    ISSUE_TRACKER_SETTINGS_OPENERS[providerId]();
}

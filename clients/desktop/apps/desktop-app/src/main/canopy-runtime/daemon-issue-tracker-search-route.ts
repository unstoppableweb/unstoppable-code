import { parseLinearIdentifier } from '@canopy/desktop-shared/lib/create-from-reference';
import type { LinearTicketSearchResult } from '@canopy/desktop-shared/types';
import {
  CORE_INTEGRATION_ISSUE_TRACKER_FAILURE_CODES,
  JIRA_ISSUE_TRACKER,
  type CoreIntegrationIssueTrackerIssuesSearchParams,
  type CoreIntegrationIssueTrackerIssuesSearchResult,
  type IssueTrackerIssueSearchItem,
} from '@canopy/protocol/canopy-core';
import {
  compactIssueLinkQuery,
  deriveIssueBranchName,
  ISSUE_TRACKER_PROVIDER_IDS,
  LEGACY_LINEAR_SEARCH_FAILURE_TEXT,
  LINEAR_ISSUE_TRACKER,
  parseIssueTrackerLink,
  type IssueTrackerIssueSummary,
  type IssueTrackerSearchFailure,
  type IssueTrackerSearchFailureReason,
  type IssueTrackerSearchResponse,
  type KnownIssueTrackerProviderId,
} from '@canopy/protocol/issue-trackers';
import {
  LINEAR_ISSUE_IDENTIFIER_PATTERN,
  parseLinearIssueSearchQuery,
} from '@canopy/protocol/reference-previews';
import {
  DAEMON_LINEAR_ISSUE_SEARCH_DEADLINE_MS,
  extractOperationCode,
  issueTrackerQueryPeer,
  resolveDesktopLinearSearchEndpoint,
  runGuardedDaemonQuery,
  withTrackerChoice,
  type IssueTrackerEndpoint,
} from './daemon-linear-issue-search-route';

const SEARCH = 'core.integration.issueTracker.issues.search';

interface IssueTrackerRouteProvider {
  readonly endpoint: IssueTrackerEndpoint;
  readonly exactIdentifier: (query: string) => string | null;
}

function linearExactIdentifier(query: string): string | null {
  const raw =
    parseLinearIdentifier(query) ?? parseLinearIdentifier(query.toUpperCase());
  return raw && LINEAR_ISSUE_IDENTIFIER_PATTERN.test(raw.toUpperCase())
    ? raw.toUpperCase()
    : null;
}

function jiraExactIdentifier(query: string): string | null {
  const key = query.toUpperCase();
  return JIRA_ISSUE_TRACKER.isIssueIdentifier(key)
    ? key
    : (JIRA_ISSUE_TRACKER.parseLink(query)?.identifier ?? null);
}

const ISSUE_TRACKER_ROUTE_PROVIDERS: Readonly<
  Record<KnownIssueTrackerProviderId, IssueTrackerRouteProvider>
> = {
  linear: {
    endpoint: resolveDesktopLinearSearchEndpoint,
    exactIdentifier: linearExactIdentifier,
  },
  jira: {
    endpoint: 'chosen-by-daemon',
    exactIdentifier: jiraExactIdentifier,
  },
};

const owner = new AbortController();

export interface IssueTrackerSearchRoute {
  readonly branchPrefix?: () => Promise<string>;
  readonly reportBranchPrefixFailure?: (error: unknown) => void;
  readonly isOffered?: (providerId: string) => boolean;
}

function failureReason(error: unknown): IssueTrackerSearchFailureReason {
  switch (extractOperationCode(error)) {
    case CORE_INTEGRATION_ISSUE_TRACKER_FAILURE_CODES.notAuthenticated:
      return 'not-connected';
    case CORE_INTEGRATION_ISSUE_TRACKER_FAILURE_CODES.unauthorized:
      return 'unauthorized';
    case CORE_INTEGRATION_ISSUE_TRACKER_FAILURE_CODES.rateLimited:
      return 'rate-limited';
    default:
      return 'unreachable';
  }
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined;
}

type ProviderOutcome =
  | { ok: true; isExcluded: boolean; issues: IssueTrackerIssueSummary[] }
  | {
      ok: false;
      failure: IssueTrackerSearchFailure;
      exact: boolean;
      isReported: boolean;
      error: unknown;
    };

async function searchProviders(
  request: unknown,
  route: IssueTrackerSearchRoute,
): Promise<readonly ProviderOutcome[]> {
  if (typeof request !== 'object' || request === null) return [];
  const isOffered = (providerId: string): boolean =>
    providerId === LINEAR_ISSUE_TRACKER.id ||
    route.isOffered?.(providerId) === true;
  const offered = ISSUE_TRACKER_PROVIDER_IDS.filter(isOffered);
  const hasChoice = offered.length > 1;
  const typed: unknown = Reflect.get(request, 'query');
  const query = parseLinearIssueSearchQuery(
    hasChoice && typeof typed === 'string'
      ? compactIssueLinkQuery(typed)
      : typed,
  );
  if (query === null) return [];
  const link = parseIssueTrackerLink(query, { isOffered });
  const isOtherLink = link === null && /^https?:\/\//i.test(query);
  const requestedProviderId =
    link?.providerId ?? optionalString(Reflect.get(request, 'providerId'));
  const projectId = optionalString(Reflect.get(request, 'projectId'));

  let prefix: Promise<string> | null = null;
  const branchPrefix = (): Promise<string> => {
    prefix ??= (route.branchPrefix?.() ?? Promise.resolve('')).catch(
      (error: unknown) => {
        route.reportBranchPrefixFailure?.(error);
        return '';
      },
    );
    return prefix;
  };
  const summarize = async (
    providerId: string,
    issue: IssueTrackerIssueSearchItem,
  ): Promise<IssueTrackerIssueSummary> => ({
    providerId,
    id: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    description: issue.description,
    url: issue.url,
    ...(issue.priority === undefined ? {} : { priority: issue.priority }),
    ...(issue.priorityLabel === undefined
      ? {}
      : { priorityLabel: issue.priorityLabel }),
    branchName:
      issue.branchName?.trim() ||
      deriveIssueBranchName(issue, await branchPrefix()),
    ...(issue.attachments === undefined
      ? {}
      : { attachments: issue.attachments }),
    ...(issue.attachmentsComplete === undefined
      ? {}
      : { attachmentsComplete: issue.attachmentsComplete }),
    ...(issue.movedFrom === undefined ? {} : { movedFrom: issue.movedFrom }),
  });

  const isTextSearch = offered.every(
    (id) => ISSUE_TRACKER_ROUTE_PROVIDERS[id].exactIdentifier(query) === null,
  );

  const outcomes = await Promise.all(
    offered
      .filter(
        (id) => requestedProviderId === undefined || id === requestedProviderId,
      )
      .map(async (providerId): Promise<ProviderOutcome> => {
        const provider = ISSUE_TRACKER_ROUTE_PROVIDERS[providerId];
        const identifier = provider.exactIdentifier(query);
        const search = (
          searchedProjectId: string | undefined,
        ): Promise<CoreIntegrationIssueTrackerIssuesSearchResult> =>
          runGuardedDaemonQuery(
            SEARCH,
            owner.signal,
            DAEMON_LINEAR_ISSUE_SEARCH_DEADLINE_MS,
            (client, target, options) =>
              withTrackerChoice(hasChoice, (choice) => {
                const params: CoreIntegrationIssueTrackerIssuesSearchParams = {
                  providerId,
                  query,
                  ...(searchedProjectId
                    ? { projectId: searchedProjectId }
                    : {}),
                  ...(identifier ? { exactIdentifier: identifier } : {}),
                  ...choice,
                  ...target,
                };
                return client.query(SEARCH, params, options);
              }),
            issueTrackerQueryPeer(provider.endpoint),
          );
        try {
          let result = await search(projectId);
          if (result.excluded && providerId === requestedProviderId)
            result = await search(undefined);
          if (result.excluded)
            return { ok: true, isExcluded: true, issues: [] };
          return {
            ok: true,
            isExcluded: false,
            issues: await Promise.all(
              result.issues.map((issue) => summarize(providerId, issue)),
            ),
          };
        } catch (error) {
          const reason = failureReason(error);
          const exact =
            identifier !== null ||
            (isOtherLink && providerId === requestedProviderId);
          return {
            ok: false,
            failure: { providerId, reason },
            exact,
            isReported: exact || (hasChoice && isTextSearch),
            error,
          };
        }
      }),
  );
  const linked = isOtherLink
    ? outcomes.filter(
        (outcome) =>
          outcome.ok &&
          outcome.issues.some(
            ({ providerId }) => providerId !== LINEAR_ISSUE_TRACKER.id,
          ),
      )
    : [];
  return linked.length > 0 ? linked : outcomes;
}

export async function searchIssueTrackerIssuesInDaemon(
  request: unknown,
  route: IssueTrackerSearchRoute = {},
): Promise<IssueTrackerSearchResponse> {
  const response: IssueTrackerSearchResponse = { issues: [], failures: [] };
  const outcomes = await searchProviders(request, route);
  const isNoneConnected = outcomes.every((outcome) =>
    outcome.ok
      ? outcome.isExcluded
      : outcome.failure.reason === 'not-connected',
  );
  for (const outcome of outcomes) {
    if (outcome.ok) response.issues.push(...outcome.issues);
    else if (
      outcome.isReported &&
      (outcome.exact ||
        isNoneConnected ||
        outcome.failure.reason !== 'not-connected')
    )
      response.failures.push(outcome.failure);
  }
  return response;
}

export async function searchLinearIssuesThroughIssueTrackers(
  query: string,
  route: IssueTrackerSearchRoute = {},
): Promise<LinearTicketSearchResult[]> {
  const issues: IssueTrackerIssueSummary[] = [];
  for (const outcome of await searchProviders(
    { query },
    { ...route, isOffered: () => false },
  )) {
    if (outcome.ok) {
      issues.push(
        ...outcome.issues.filter(
          (issue) => issue.providerId === LINEAR_ISSUE_TRACKER.id,
        ),
      );
      continue;
    }
    const { providerId, reason } = outcome.failure;
    if (!outcome.exact || providerId !== LINEAR_ISSUE_TRACKER.id) continue;
    const error = Object.defineProperty(
      new Error(LEGACY_LINEAR_SEARCH_FAILURE_TEXT[reason]),
      'cause',
      { value: outcome.error, configurable: true },
    );
    throw error;
  }
  return issues.map((issue): LinearTicketSearchResult => ({
    id: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    description: issue.description,
    url: issue.url,
    priority: issue.priority ?? 0,
    priorityLabel: issue.priorityLabel ?? '',
    branchName: issue.branchName,
    ...(issue.attachments === undefined
      ? {}
      : { attachments: issue.attachments }),
    ...(issue.attachmentsComplete === undefined
      ? {}
      : { attachmentsComplete: issue.attachmentsComplete }),
  }));
}

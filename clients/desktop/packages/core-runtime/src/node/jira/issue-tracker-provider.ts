import { createHash } from 'node:crypto';
import {
  createJiraIssueTracker,
  ISSUE_TRACKER_KEY_PREFIXES_MAX,
  ISSUE_TRACKER_SEARCH_RESULTS_MAX,
  JIRA_ISSUE_KEY_PATTERN,
  JIRA_ISSUE_TRACKER,
  jiraRedactionForms,
  type CoreIntegrationIssueTrackerCredentialPresenceResult,
  type CoreIntegrationIssueTrackerIssueReadResult,
  type IssueTrackerFailureKind,
  type IssueTrackerIssueSearchItem,
  type IssueTrackerLink,
} from '@canopy/protocol/canopy-core';
import {
  LINEAR_ISSUE_TITLE_MAX_CODE_POINTS,
  parseLinearIssueSearchQuery,
} from '@canopy/protocol/reference-previews';
import type { CanopyHandlerContext } from '../../runtime/types';
import type { GitHubCredentialUse } from '../git/github-credential-lease';
import { untilAborted } from '../mcp-oauth/abort';
import {
  IssueTrackerProviderError,
  type IssueTrackerKeyPrefixesResult,
  type IssueTrackerProvider,
} from '../issue-tracker/provider';
import { boundedText, descriptionExcerpt } from '../issue-tracker/preview-text';
import {
  JiraRequestError,
  readJiraAccount,
  withConfirmedJiraToken,
  type JiraConnection,
  type JiraFailureKind,
  type JiraRequestOptions,
  type JiraTransport,
} from './client';
import {
  jiraTextQuery,
  listJiraProjectKeys,
  readJiraIssue,
  readJiraRemoteLinks,
  searchJiraIssues,
  type JiraIssue,
  type JiraRequestScope,
} from './issue';

const PULL_REQUEST_PATTERN = /^https:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/\d+/;
const KEYS_FRESH_MS = 5 * 60 * 1000;
const KEYS_RETRY_MS = 60 * 1000;
const KEYS_REFRESH_TIMEOUT_MS = 30 * 1000;

export type JiraConnectionsResolution =
  | {
      readonly kind: 'ok';
      readonly connections: readonly JiraConnection[];
      readonly admit: <T>(use: () => T) => Promise<GitHubCredentialUse<T>>;
    }
  | { readonly kind: 'absent' }
  | { readonly kind: 'stale' }
  | { readonly kind: 'blocked'; readonly unreadable?: true };

export type JiraPartialRead = 'links' | 'search';

export interface JiraIssueTrackerProviderOptions {
  readonly resolveConnections: () => Promise<JiraConnectionsResolution>;
  readonly resolveAccountId: () => Promise<string>;
  readonly readCredentialPresence: () => Promise<CoreIntegrationIssueTrackerCredentialPresenceResult>;
  readonly transport: JiraTransport;
  readonly isGuardedEgress?: boolean;
  readonly reportReadFailure: (
    read: JiraPartialRead,
    failure: JiraFailureKind,
  ) => void;
  readonly now?: () => number;
}

interface SiteRead {
  readonly connection: JiraConnection;
  readonly scope: JiraRequestScope;
}

type SiteResult<T> =
  | { readonly ok: true; readonly site: SiteRead; readonly value: T }
  | {
      readonly ok: false;
      readonly site: SiteRead;
      readonly error: JiraRequestError;
    };

interface SiteKeys {
  keys: readonly string[] | null;
  fetchedAt: number;
  failure: JiraRequestError | null;
  retryAt: number;
  pending: Promise<void> | null;
}

const FAILURE_ORDER: readonly JiraFailureKind[] = [
  'credentialStale',
  'unauthorized',
  'forbidden',
  'rateLimited',
  'deadlineExceeded',
  'unreachable',
  'notConnected',
  'notFound',
];

const UNANSWERED: readonly JiraFailureKind[] = [
  'rateLimited',
  'deadlineExceeded',
  'unreachable',
];

const FAILURES: Readonly<
  Record<
    JiraFailureKind,
    { readonly failure: IssueTrackerFailureKind; readonly message: string }
  >
> = {
  notConnected: {
    failure: 'notAuthenticated',
    message: 'Connect Jira to look up this issue.',
  },
  credentialStale: {
    failure: 'credentialStale',
    message: 'Couldn’t load the saved Jira connection. Try again.',
  },
  unauthorized: {
    failure: 'unauthorized',
    message: 'Reconnect Jira to look up this issue.',
  },
  forbidden: {
    failure: 'unauthorized',
    message: 'This Jira account can’t look up issues. Check its access.',
  },
  rateLimited: {
    failure: 'rateLimited',
    message: 'Jira is rate limiting requests. Try again shortly.',
  },
  notFound: {
    failure: 'unreachable',
    message: 'Couldn’t reach Jira. Try again.',
  },
  unreachable: {
    failure: 'unreachable',
    message: 'Couldn’t reach Jira. Try again.',
  },
  deadlineExceeded: {
    failure: 'unreachable',
    message: 'Jira took too long to answer. Try again.',
  },
};

function providerError(error: JiraRequestError): IssueTrackerProviderError {
  const { failure, message } = FAILURES[error.kind];
  return new IssueTrackerProviderError(failure, message);
}

function digest(...parts: readonly string[]): string {
  return createHash('sha256')
    .update(JSON.stringify(['jira-reference-preview', ...parts]))
    .digest('base64url')
    .slice(0, 24);
}

function connectionKey({ site, email, token }: JiraConnection): string {
  return digest(site, email, token);
}

function byFailureOrder(
  failures: readonly JiraRequestError[],
): readonly JiraRequestError[] {
  return [...failures].sort(
    (left, right) =>
      FAILURE_ORDER.indexOf(left.kind) - FAILURE_ORDER.indexOf(right.kind),
  );
}

function failuresOf<T>(
  results: readonly SiteResult<T>[],
): readonly JiraRequestError[] {
  return byFailureOrder(
    results.flatMap((result) => (result.ok ? [] : [result.error])),
  );
}

function isDisconnected({ kind }: JiraRequestError): boolean {
  return kind === 'unauthorized' || kind === 'notConnected';
}

function searchItem(
  { connection }: SiteRead,
  issue: JiraIssue,
  attachments: Pick<
    IssueTrackerIssueSearchItem,
    'attachments' | 'attachmentsComplete' | 'movedFrom'
  > = {},
): IssueTrackerIssueSearchItem {
  const priorityLabel = boundedText(issue.priority);
  return {
    id: digest(connection.site, issue.id),
    identifier: issue.key,
    title: boundedText(issue.summary, 4_096) ?? issue.key,
    description: issue.description,
    url: issue.url,
    ...(priorityLabel === null ? {} : { priorityLabel }),
    ...attachments,
  };
}

function previewResult(
  issue: JiraIssue,
  scope: string,
): CoreIntegrationIssueTrackerIssueReadResult {
  return {
    status: 'ok',
    scope,
    issue: {
      identifier: issue.key,
      title:
        boundedText(issue.summary, LINEAR_ISSUE_TITLE_MAX_CODE_POINTS) ??
        issue.key,
      url: issue.url,
      description: descriptionExcerpt(issue.description),
      status: boundedText(issue.status),
      statusType: issue.statusType,
      assignee: boundedText(issue.assignee),
      assigneeAvatarUrl: issue.assigneeAvatarUrl,
      project: boundedText(issue.project),
      updatedAt: issue.updatedAt,
    },
  };
}

export function createJiraIssueTrackerProvider(
  options: JiraIssueTrackerProviderOptions,
): IssueTrackerProvider {
  const { transport } = options;
  const now = options.now ?? Date.now;
  const siteKeys = new Map<string, SiteKeys>();

  const refuseOtherTarget = (request: {
    readonly expectedEndpoint?: string;
    readonly requireGuardedEgress?: boolean;
  }): void => {
    if (
      (request.expectedEndpoint !== undefined &&
        request.expectedEndpoint !== transport.endpoint) ||
      (request.requireGuardedEgress === true && !options.isGuardedEgress)
    )
      throw new JiraRequestError('unreachable');
  };

  const openSites = async (
    context: Pick<CanopyHandlerContext, 'signal' | 'metadata'>,
  ): Promise<readonly SiteRead[]> => {
    context.signal.throwIfAborted();
    const resolved = await options.resolveConnections();
    if (resolved.kind === 'absent') throw new JiraRequestError('notConnected');
    if (resolved.kind === 'stale')
      throw new JiraRequestError('credentialStale');
    if (resolved.kind === 'blocked') throw new JiraRequestError('unreachable');
    if (resolved.connections.length === 0)
      throw new JiraRequestError('notConnected');
    const deadlineAt = context.metadata.deadlineAt;
    const requestOptions: JiraRequestOptions = {
      signal: context.signal,
      ...(deadlineAt === undefined
        ? {}
        : { deadlineAtMs: Date.parse(deadlineAt) }),
      admit: async (send) => {
        const admitted = await resolved.admit(send);
        if (admitted.kind === 'admitted') return admitted.value;
        switch (admitted.reason) {
          case 'absent':
            throw new JiraRequestError('notConnected');
          case 'stale':
            throw new JiraRequestError('credentialStale');
          default:
            throw new JiraRequestError('unreachable');
        }
      },
    };
    const redactionForms = jiraRedactionForms(resolved.connections);
    return resolved.connections.map((connection) => ({
      connection,
      scope: { transport, connection, redactionForms, options: requestOptions },
    }));
  };

  const sitesNamed = (
    sites: readonly SiteRead[],
    site: string | undefined,
  ): readonly SiteRead[] => {
    if (site === undefined) return sites;
    const wanted = site.toLowerCase();
    return sites.filter(
      ({ connection }) =>
        connection.site === wanted ||
        connection.linkHost?.toLowerCase() === wanted,
    );
  };

  const atSite = (
    sites: readonly SiteRead[],
    site: string | undefined,
  ): readonly SiteRead[] => {
    const matching = sitesNamed(sites, site);
    if (matching.length === 0) throw new JiraRequestError('notConnected');
    return matching;
  };

  const readSites = <T>(
    sites: readonly SiteRead[],
    read: (site: SiteRead) => Promise<T>,
    isInconclusive: (value: T) => boolean,
  ): Promise<readonly SiteResult<T>[]> =>
    Promise.all(
      sites.map(async (site): Promise<SiteResult<T>> => {
        try {
          return {
            ok: true,
            site,
            value: await withConfirmedJiraToken(
              transport,
              site.connection,
              () => read(site),
              isInconclusive,
              site.scope.options,
            ),
          };
        } catch (error) {
          if (error instanceof JiraRequestError)
            return { ok: false, site, error };
          throw error;
        }
      }),
    );

  const readIssueAtSites = (
    sites: readonly SiteRead[],
    key: string,
  ): Promise<readonly SiteResult<JiraIssue>[]> =>
    readSites(
      sites,
      (site) => readJiraIssue(site.scope, key),
      () => false,
    );

  const withRemoteLinks = async (
    site: SiteRead,
    issue: JiraIssue,
    key: string,
  ): Promise<IssueTrackerIssueSearchItem> => {
    const moved = issue.key === key ? {} : { movedFrom: key };
    try {
      const { links, complete } = await readJiraRemoteLinks(
        site.scope,
        issue.key,
      );
      return searchItem(site, issue, {
        ...moved,
        attachments: links.map((link) => ({
          url: link.url,
          source: boundedText(link.source),
          title: boundedText(link.title, 1_024),
        })),
        attachmentsComplete:
          complete && links.some(({ url }) => PULL_REQUEST_PATTERN.test(url)),
      });
    } catch (error) {
      if (
        !(error instanceof JiraRequestError) ||
        error.kind === 'deadlineExceeded'
      )
        throw error;
      options.reportReadFailure('links', error.kind);
      return searchItem(site, issue, { ...moved, attachmentsComplete: false });
    }
  };

  const linkIn = (
    sites: readonly SiteRead[],
    query: string,
  ): IssueTrackerLink | null =>
    createJiraIssueTracker(sites.map(({ connection }) => connection)).parseLink(
      query,
    );

  const findExact = async (
    sites: readonly SiteRead[],
    key: string,
    everySiteAnswers: boolean,
  ): Promise<{
    readonly issues: readonly IssueTrackerIssueSearchItem[];
    readonly unanswered: ReadonlyMap<SiteRead, JiraRequestError>;
    readonly skipped: readonly JiraRequestError[];
  }> => {
    const results = await readIssueAtSites(sites, key);
    const found = results.some((result) => result.ok);
    const skipped = failuresOf(results).filter(
      ({ kind }) => kind !== 'notFound' && !(found && kind === 'forbidden'),
    );
    const [failure] = skipped;
    if (everySiteAnswers && failure) throw failure;
    return {
      issues: await Promise.all(
        results.flatMap((result) =>
          result.ok ? [withRemoteLinks(result.site, result.value, key)] : [],
        ),
      ),
      unanswered: new Map(
        results.flatMap((result) =>
          !result.ok && UNANSWERED.includes(result.error.kind)
            ? [[result.site, result.error] as const]
            : [],
        ),
      ),
      skipped,
    };
  };

  const reportSkippedSites = (failures: Iterable<JiraRequestError>): void => {
    for (const { kind } of failures) options.reportReadFailure('search', kind);
  };

  const findText = async (
    sites: readonly SiteRead[],
    query: string,
  ): Promise<readonly IssueTrackerIssueSearchItem[]> => {
    const jql = jiraTextQuery(query);
    if (jql === null) return [];
    const results = await readSites(
      sites,
      (site) => searchJiraIssues(site.scope, jql),
      (issues) => issues.length === 0,
    );
    const issues = results
      .flatMap((result) =>
        result.ok
          ? result.value.map((issue) => ({ site: result.site, issue }))
          : [],
      )
      .sort(
        ({ issue: left }, { issue: right }) =>
          (Date.parse(right.updatedAt) || 0) -
          (Date.parse(left.updatedAt) || 0),
      )
      .slice(0, ISSUE_TRACKER_SEARCH_RESULTS_MAX)
      .map(({ site, issue }) => searchItem(site, issue));
    const failures = failuresOf(results);
    const [failure] = failures;
    if (issues.length === 0 && failure) throw failure;
    reportSkippedSites(failures);
    return issues;
  };

  const refreshKeys = async (
    site: SiteRead,
    entry: SiteKeys,
  ): Promise<void> => {
    const { admit } = site.scope.options ?? {};
    const options: JiraRequestOptions = {
      ...(admit === undefined ? {} : { admit }),
      deadlineAtMs: Date.now() + KEYS_REFRESH_TIMEOUT_MS,
    };
    const [result] = await readSites(
      [{ ...site, scope: { ...site.scope, options } }],
      ({ scope }) => listJiraProjectKeys(scope),
      (keys) => keys.length === 0,
    );
    if (result?.ok) {
      entry.keys = result.value;
      entry.fetchedAt = now();
      entry.failure = null;
      entry.retryAt = entry.fetchedAt + KEYS_FRESH_MS;
      return;
    }
    entry.failure = result?.error ?? new JiraRequestError('unreachable');
    if (isDisconnected(entry.failure) || entry.failure.kind === 'forbidden')
      entry.keys = null;
    entry.retryAt = now() + (entry.failure.retryAfterMs ?? KEYS_RETRY_MS);
  };

  const keysOf = async (
    site: SiteRead,
    signal: AbortSignal,
  ): Promise<SiteKeys> => {
    const id = connectionKey(site.connection);
    let entry = siteKeys.get(id);
    if (!entry) {
      entry = {
        keys: null,
        fetchedAt: 0,
        failure: null,
        retryAt: 0,
        pending: null,
      };
      siteKeys.set(id, entry);
    }
    if (entry.pending === null && now() >= entry.retryAt) {
      const known = entry;
      entry.pending = refreshKeys(site, known).finally(() => {
        known.pending = null;
      });
    }
    if (entry.pending) await untilAborted(entry.pending, signal);
    return entry;
  };

  const forgetOtherConnections = (sites: readonly SiteRead[]): void => {
    const current = new Set(
      sites.map(({ connection }) => connectionKey(connection)),
    );
    for (const id of siteKeys.keys()) if (!current.has(id)) siteKeys.delete(id);
  };

  const scopeOf = async (sites: readonly SiteRead[]): Promise<string> =>
    digest(
      await options.resolveAccountId(),
      ...sites.map(({ connection }) => connectionKey(connection)).sort(),
    );

  return {
    descriptor: JIRA_ISSUE_TRACKER,
    isIssueLink: async (query, context) => {
      if (JIRA_ISSUE_TRACKER.parseLink(query) !== null) return true;
      if (!query.includes('/')) return false;
      context.signal.throwIfAborted();
      const resolved = await options.resolveConnections();
      return (
        resolved.kind === 'ok' &&
        createJiraIssueTracker(resolved.connections).parseLink(query) !== null
      );
    },
    searchIssues: async (request, context) => {
      const query = parseLinearIssueSearchQuery(request.query);
      if (query === null) return [];
      try {
        refuseOtherTarget(request);
        const sites = await openSites(context);
        const link = linkIn(sites, query);
        if (link !== null)
          return (
            await findExact(atSite(sites, link.site), link.identifier, true)
          ).issues;
        const searched = atSite(sites, request.site);
        const key = (request.exactIdentifier ?? query).toUpperCase();
        if (!JIRA_ISSUE_KEY_PATTERN.test(key))
          return await findText(searched, query);
        const { issues, unanswered, skipped } = await findExact(
          searched,
          key,
          request.exactIdentifier !== undefined,
        );
        if (issues.length > 0) {
          reportSkippedSites(skipped);
          return issues;
        }
        const matches = await findText(
          searched.filter(
            (site) => unanswered.get(site)?.kind !== 'rateLimited',
          ),
          query,
        );
        const [failure] = byFailureOrder([...unanswered.values()]);
        if (matches.length === 0 && failure) throw failure;
        reportSkippedSites(
          [...unanswered.values()].filter(({ kind }) => kind === 'rateLimited'),
        );
        return matches;
      } catch (error) {
        if (error instanceof JiraRequestError) throw providerError(error);
        throw error;
      }
    },
    readIssue: async ({ identifier, site, ...request }, context) => {
      let scope: string;
      let connected: number;
      let results: readonly SiteResult<JiraIssue>[];
      try {
        refuseOtherTarget(request);
        const sites = await openSites(context);
        scope = await scopeOf(sites);
        connected = sites.length;
        const searched = sitesNamed(sites, site);
        if (searched.length === 0) return { status: 'unavailable', scope };
        results = await readIssueAtSites(searched, identifier.toUpperCase());
      } catch (error) {
        if (!(error instanceof JiraRequestError)) throw error;
        return error.kind === 'notConnected'
          ? { status: 'disconnected' }
          : { status: 'failed' };
      }
      const found = results.flatMap((result) =>
        result.ok ? [result.value] : [],
      );
      const failures = failuresOf(results).filter(
        ({ kind }) => kind !== 'notFound' && kind !== 'forbidden',
      );
      if (failures.length === 0) {
        const [issue] = found;
        return issue && found.length === 1
          ? previewResult(issue, scope)
          : { status: 'unavailable', scope };
      }
      if (failures.length === connected && failures.every(isDisconnected))
        return { status: 'disconnected' };
      const limited = failures.find(({ kind }) => kind === 'rateLimited');
      if (limited)
        return { status: 'rate-limited', retryAfterMs: limited.retryAfterMs };
      return { status: 'failed' };
    },
    listKeyPrefixes: async (
      context,
      request = {},
    ): Promise<IssueTrackerKeyPrefixesResult> => {
      let sites: readonly SiteRead[];
      try {
        refuseOtherTarget(request);
        sites = await openSites(context);
      } catch (error) {
        if (!(error instanceof JiraRequestError)) throw error;
        if (error.kind === 'notConnected') return { status: 'disconnected' };
        throw providerError(error);
      }
      forgetOtherConnections(sites);
      const scope = await scopeOf(sites);
      const searched = sitesNamed(sites, request.site);
      const entries = await Promise.all(
        searched.map((site) => keysOf(site, context.signal)),
      );
      const fresh = entries.filter((entry) => entry.failure === null);
      const isIncomplete = entries.some(
        ({ keys, failure }) =>
          keys === null &&
          failure !== null &&
          UNANSWERED.includes(failure.kind),
      );
      if (fresh.length > 0 && !isIncomplete)
        return {
          status: 'ok',
          scope,
          keys: [...new Set(entries.flatMap((entry) => entry.keys ?? []))]
            .sort()
            .slice(0, ISSUE_TRACKER_KEY_PREFIXES_MAX),
          fetchedAt: Math.min(...fresh.map((entry) => entry.fetchedAt)),
        };
      const failures = entries.flatMap((entry) => entry.failure ?? []);
      if (failures.length === sites.length && failures.every(isDisconnected))
        return { status: 'disconnected' };
      return failures.some(({ kind }) => kind === 'rateLimited')
        ? {
            status: 'rate-limited',
            scope,
            retryAfterMs: Math.max(
              0,
              Math.max(
                ...entries.flatMap((entry) =>
                  entry.failure === null ? [] : [entry.retryAt],
                ),
              ) - now(),
            ),
          }
        : { status: 'failed', scope };
    },
    checkCredential: async (request, context) => {
      try {
        refuseOtherTarget(request);
        const results = await readSites(
          await openSites(context),
          ({ connection, scope }) =>
            readJiraAccount(transport, connection, scope.options),
          () => false,
        );
        const [failure] = failuresOf(results);
        if (failure) throw failure;
        const [first] = results;
        const displayName = first?.ok
          ? boundedText(first.value.displayName)
          : null;
        return displayName === null
          ? { valid: true }
          : { valid: true, displayName };
      } catch (error) {
        if (!(error instanceof JiraRequestError)) throw error;
        switch (error.kind) {
          case 'credentialStale':
            throw providerError(error);
          case 'notConnected':
            return { valid: false, errorKind: 'absent' };
          case 'unauthorized':
          case 'forbidden':
            return { valid: false, errorKind: 'unauthorized' };
          default:
            return { valid: false, errorKind: 'unreachable' };
        }
      }
    },
    readCredentialPresence: () => options.readCredentialPresence(),
  };
}

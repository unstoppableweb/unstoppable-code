import type {
  IssueTrackerLink,
  IssueTrackerProviderDescriptor,
} from './issue-tracker-descriptor';

export const JIRA_ISSUE_TRACKER_PROVIDER_ID = 'jira';

export const JIRA_CLOUD_SITE_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.atlassian\.net$/;
export const JIRA_ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]{0,31}-[1-9]\d{0,8}$/;

const LINK_MAX_LENGTH = 2_048;

export interface JiraLinkSite {
  readonly site: string;
  readonly linkHost: string | null;
}

export function jiraIssueUrl(site: string, identifier: string): string {
  return `https://${site}/browse/${identifier}`;
}

export function jiraProjectKeyOf(identifier: string): string | null {
  return JIRA_ISSUE_KEY_PATTERN.test(identifier)
    ? identifier.slice(0, identifier.lastIndexOf('-'))
    : null;
}

function linkUrl(value: string): URL | null {
  const text = value.trim();
  if (text.length > LINK_MAX_LENGTH || /\s/.test(text)) return null;
  const href = /^https?:\/\//i.test(text) ? text : `https://${text}`;
  if (!URL.canParse(href)) return null;
  const url = new URL(href);
  return url.username || url.password || url.port ? null : url;
}

export function jiraCloudSiteOf(input: string): string | null {
  const text = input.trim().toLowerCase();
  const host = /^[a-z0-9-]+$/.test(text)
    ? `${text}.atlassian.net`
    : linkUrl(text)?.hostname;
  return host !== undefined && JIRA_CLOUD_SITE_PATTERN.test(host) ? host : null;
}

function pathIssueKey(path: string): string | undefined {
  const segments = path.split('/').filter((segment) => segment.length > 0);
  return segments.includes('queues')
    ? segments[segments.length - 1]
    : segments.find((_segment, index) =>
        ['browse', 'issues'].includes(segments[index - 1] ?? ''),
      );
}

function parseJiraLink(
  value: string,
  sites: readonly JiraLinkSite[],
): IssueTrackerLink | null {
  const url = linkUrl(value);
  if (url === null) return null;
  const host = url.hostname.toLowerCase();
  const site = JIRA_CLOUD_SITE_PATTERN.test(host)
    ? host
    : sites.find(({ linkHost }) => linkHost?.toLowerCase() === host)?.site;
  if (site === undefined) return null;
  const identifier = (
    url.searchParams.get('selectedIssue') ?? pathIssueKey(url.pathname)
  )?.toUpperCase();
  return identifier !== undefined && JIRA_ISSUE_KEY_PATTERN.test(identifier)
    ? { identifier, site }
    : null;
}

export function createJiraIssueTracker(
  sites: readonly JiraLinkSite[] = [],
): IssueTrackerProviderDescriptor {
  return {
    id: JIRA_ISSUE_TRACKER_PROVIDER_ID,
    label: 'Jira',
    isIssueIdentifier: (value) => JIRA_ISSUE_KEY_PATTERN.test(value),
    keyPrefixOf: jiraProjectKeyOf,
    parseLink: (url) => parseJiraLink(url, sites),
  };
}

export const JIRA_ISSUE_TRACKER: IssueTrackerProviderDescriptor =
  createJiraIssueTracker();

import { z } from 'zod';
import {
  LINEAR_ISSUE_TRACKER as LINEAR_ISSUE_TRACKER_PROVIDER,
  type IssueTrackerProviderDescriptor as IssueTrackerProviderContract,
} from '../canopy-core/core/integration/issue-tracker';
import {
  JIRA_ISSUE_KEY_TOKEN,
  type IssueReferenceShape,
} from '../reference-previews';
import { ISSUE_TRACKER_PROVIDER_ID_PATTERN } from '../canopy-core/core/integration/issue-tracker-provider-id';
import {
  createJiraIssueTracker,
  JIRA_ISSUE_TRACKER as JIRA_ISSUE_TRACKER_PROVIDER,
  type JiraLinkSite,
} from '../canopy-core/core/integration/jira-issue-tracker';

export { jiraIssueUrl } from '../canopy-core/core/integration/jira-issue-tracker';
export type { JiraLinkSite } from '../canopy-core/core/integration/jira-issue-tracker';
export { compactIssueLinkQuery } from './link-query';

export {
  deriveIssueBranchName,
  ISSUE_BRANCH_SLUG_MAX_LENGTH,
  issueBranchName,
} from './branch-name';

export interface IssueTrackerProviderDescriptor extends Pick<
  IssueTrackerProviderContract,
  'id' | 'label'
> {
  readonly ticketNoun: string;
  readonly credentialNoun?: string;
}

export const ISSUE_TRACKER_PROVIDER_IDS = ['linear', 'jira'] as const;

export type KnownIssueTrackerProviderId =
  (typeof ISSUE_TRACKER_PROVIDER_IDS)[number];

export const LINEAR_ISSUE_TRACKER: IssueTrackerProviderDescriptor = {
  id: LINEAR_ISSUE_TRACKER_PROVIDER.id,
  label: LINEAR_ISSUE_TRACKER_PROVIDER.label,
  ticketNoun: 'ticket',
};

export const JIRA_ISSUE_TRACKER: IssueTrackerProviderDescriptor = {
  id: JIRA_ISSUE_TRACKER_PROVIDER.id,
  label: JIRA_ISSUE_TRACKER_PROVIDER.label,
  ticketNoun: 'issue',
  credentialNoun: 'API token',
};

const ISSUE_TRACKER_DESCRIPTORS: Readonly<
  Record<KnownIssueTrackerProviderId, IssueTrackerProviderDescriptor>
> = {
  linear: LINEAR_ISSUE_TRACKER,
  jira: JIRA_ISSUE_TRACKER,
};

export const ISSUE_TRACKER_PROVIDERS: readonly IssueTrackerProviderDescriptor[] =
  ISSUE_TRACKER_PROVIDER_IDS.map((id) => ISSUE_TRACKER_DESCRIPTORS[id]);

export function hasIssueTrackerChoice(): boolean {
  return ISSUE_TRACKER_PROVIDERS.length > 1;
}

export function isKnownIssueTrackerProviderId(
  providerId: string,
): providerId is KnownIssueTrackerProviderId {
  return ISSUE_TRACKER_PROVIDER_IDS.some((id) => id === providerId);
}

export function issueTrackerProvider(
  providerId: string,
): IssueTrackerProviderDescriptor | null {
  return (
    ISSUE_TRACKER_PROVIDERS.find((provider) => provider.id === providerId) ??
    null
  );
}

export function issueTrackerLabel(providerId: string): string {
  return issueTrackerProvider(providerId)?.label ?? 'your issue tracker';
}

export interface IssueTrackerLinkContext {
  readonly isOffered?: (providerId: KnownIssueTrackerProviderId) => boolean;
  readonly jiraSites?: readonly JiraLinkSite[];
}

const ISSUE_TRACKER_LINK_PARSERS: Readonly<
  Record<
    KnownIssueTrackerProviderId,
    (
      context: IssueTrackerLinkContext,
    ) => Pick<IssueTrackerProviderContract, 'parseLink'>
  >
> = {
  linear: () => LINEAR_ISSUE_TRACKER_PROVIDER,
  jira: ({ jiraSites }) =>
    jiraSites === undefined
      ? JIRA_ISSUE_TRACKER_PROVIDER
      : createJiraIssueTracker(jiraSites),
};

export interface IssueTrackerIssueLink {
  readonly providerId: KnownIssueTrackerProviderId;
  readonly identifier: string;
  readonly site: string;
}

export function jiraReferenceShape(
  sites: readonly JiraLinkSite[] = [],
): IssueReferenceShape {
  const tracker = createJiraIssueTracker(sites);
  return {
    id: tracker.id,
    isIssueIdentifier: (value) => tracker.isIssueIdentifier(value),
    parseLink: (value) => tracker.parseLink(value),
    keyToken: JIRA_ISSUE_KEY_TOKEN,
  };
}

export function jiraLinkOnAnyHost(value: string): IssueTrackerIssueLink | null {
  if (!/^https?:\/\//i.test(value) || !URL.canParse(value)) return null;
  const { hostname } = new URL(value);
  return parseIssueTrackerLink(value, {
    isOffered: (providerId) => providerId === JIRA_ISSUE_TRACKER.id,
    jiraSites: [{ site: hostname, linkHost: hostname }],
  });
}

export function parseIssueTrackerLink(
  value: string,
  context: IssueTrackerLinkContext = {},
): IssueTrackerIssueLink | null {
  for (const providerId of ISSUE_TRACKER_PROVIDER_IDS) {
    if (context.isOffered?.(providerId) === false) continue;
    const link =
      ISSUE_TRACKER_LINK_PARSERS[providerId](context).parseLink(value);
    if (link) return { providerId, ...link };
  }
  return null;
}

export interface IssueTrackerIssueAttachment {
  url: string;
  source?: string | null;
  title?: string | null;
}

export interface IssueTrackerIssueSummary {
  providerId: string;
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  url: string;
  priority?: number;
  priorityLabel?: string;
  branchName: string;
  attachments?: IssueTrackerIssueAttachment[];
  attachmentsComplete?: boolean;
  movedFrom?: string;
}

export interface IssueTrackerSearchRequest {
  query: string;
  projectId?: string;
  providerId?: string;
}

export const LEGACY_LINEAR_TICKET_PROMPT_KIND = 'linear-ticket';

export type IssueSnapshotPromptKind = `issue:${string}`;

export const ISSUE_SNAPSHOT_PROMPT_KIND_PATTERN = new RegExp(
  `^issue:${ISSUE_TRACKER_PROVIDER_ID_PATTERN.source.replace(/^\^/, '')}`,
);

export const ISSUE_SNAPSHOT_PROMPT_KIND_SCHEMA = z.templateLiteral([
  'issue:',
  z.string().regex(ISSUE_TRACKER_PROVIDER_ID_PATTERN),
]);

export function issueSnapshotPromptKind(
  providerId: string,
): IssueSnapshotPromptKind {
  return `issue:${providerId}`;
}

export function isIssueSnapshotPromptKind(
  value: unknown,
): value is IssueSnapshotPromptKind {
  return (
    typeof value === 'string' && ISSUE_SNAPSHOT_PROMPT_KIND_PATTERN.test(value)
  );
}

export function issueSnapshotProviderOf(promptKind: unknown): string | null {
  if (promptKind === LEGACY_LINEAR_TICKET_PROMPT_KIND)
    return LINEAR_ISSUE_TRACKER.id;
  return isIssueSnapshotPromptKind(promptKind)
    ? promptKind.slice('issue:'.length)
    : null;
}

export function issueSnapshotNoun(providerIds: readonly string[]): string {
  const distinct = [...new Set(providerIds)];
  const provider =
    distinct.length === 1 ? issueTrackerProvider(distinct[0]) : null;
  return provider ? `${provider.label} ${provider.ticketNoun}` : 'issue';
}

export function issueSnapshotFilename(
  issue: Pick<IssueTrackerIssueSummary, 'providerId' | 'identifier'>,
): string {
  const identifier = issue.identifier.toLowerCase().replace(/[^a-z0-9_-]/g, '');
  return `${issue.providerId}-${identifier}.md`;
}

export function buildIssueSnapshotMarkdown(
  issue: IssueTrackerIssueSummary,
): string {
  const description = issue.description?.trim();
  return [
    `# ${issue.identifier}: ${issue.title}`,
    '',
    `- URL: ${issue.url}`,
    ...(issue.priorityLabel === undefined
      ? []
      : [`- Priority: ${issue.priorityLabel}`]),
    `- Suggested branch: ${issue.branchName}`,
    '',
    '## Description',
    '',
    description && description.length > 0
      ? description
      : '_No description provided._',
  ].join('\n');
}

export function buildIssueTaskText(
  issue: Pick<IssueTrackerIssueSummary, 'identifier' | 'title' | 'description'>,
): string {
  const description = issue.description?.trim() ?? '';
  return description.length > 0
    ? `${issue.identifier}: ${issue.title}\n\n${description}`
    : `${issue.identifier}: ${issue.title}`;
}

export interface IssueSnapshotAttachments {
  readonly paths: ReadonlySet<string>;
  readonly noun: string;
  readonly heading: string;
}

export function issueSnapshotAttachments(
  contexts:
    | readonly { attachmentPath: string; promptKind: unknown }[]
    | undefined,
  resolvePath: (attachmentPath: string) => string = (path) => path,
): IssueSnapshotAttachments {
  const paths = new Set<string>();
  const providerIds: string[] = [];
  for (const context of contexts ?? []) {
    const providerId = issueSnapshotProviderOf(context.promptKind);
    if (providerId === null) continue;
    let path: string;
    try {
      path = resolvePath(context.attachmentPath);
    } catch {
      continue;
    }
    paths.add(path);
    providerIds.push(providerId);
  }
  const noun = issueSnapshotNoun(providerIds);
  return {
    paths,
    noun,
    heading: `${noun.charAt(0).toUpperCase()}${noun.slice(1)} snapshot attachments`,
  };
}

export const ISSUE_TRACKER_SEARCH_FAILURE_REASONS = [
  'not-connected',
  'unauthorized',
  'rate-limited',
  'unreachable',
] as const;

export type IssueTrackerSearchFailureReason =
  (typeof ISSUE_TRACKER_SEARCH_FAILURE_REASONS)[number];

export interface IssueTrackerSearchFailure {
  providerId: string;
  reason: IssueTrackerSearchFailureReason;
}

export interface IssueTrackerSearchResponse {
  issues: IssueTrackerIssueSummary[];
  failures: IssueTrackerSearchFailure[];
}

export function issueTrackerSearchFailureMessage(
  failure: IssueTrackerSearchFailure,
): string {
  const label = issueTrackerLabel(failure.providerId);
  switch (failure.reason) {
    case 'not-connected':
      return `Connect ${label} to look up this issue.`;
    case 'unauthorized':
      return `Reconnect ${label} to look up this issue.`;
    case 'rate-limited':
      return `${label} is rate limiting requests. Try again shortly.`;
    case 'unreachable':
      return `Couldn’t reach ${label}. Try again.`;
  }
}

export const LEGACY_LINEAR_SEARCH_FAILURE_TEXT: Readonly<
  Record<IssueTrackerSearchFailureReason, string>
> = {
  'not-connected': 'Connect Linear to look up this issue.',
  unauthorized: 'Reconnect Linear to look up this issue.',
  'rate-limited': 'Linear is rate limiting requests. Try again shortly.',
  unreachable: 'Couldn’t reach Linear. Try again.',
};

export function issueTrackerSearchFailureNeedsConnection(
  failure: IssueTrackerSearchFailure,
): boolean {
  return (
    failure.reason === 'not-connected' || failure.reason === 'unauthorized'
  );
}

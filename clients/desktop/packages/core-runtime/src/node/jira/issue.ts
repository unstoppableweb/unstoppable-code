import {
  JIRA_ISSUE_KEY_PATTERN,
  jiraIssueUrl,
  jiraProjectKeyOf,
} from '@canopy/protocol/canopy-core/core/integration/jira-issue-tracker';
import type { IssueStatusType } from '@canopy/protocol/reference-previews';
import { jiraDocumentToMarkdown } from './adf-to-markdown';
import {
  isJiraRecord,
  JiraRequestError,
  redactJiraText,
  requestJira,
  type JiraConnection,
  type JiraRequestOptions,
  type JiraTransport,
} from './client';

const SEARCH_PAGE_SIZE = 20;
const PROJECT_PAGE_SIZE = 100;
const MAX_PROJECT_PAGES = 50;
const MAX_REMOTE_LINKS = 50;
const MAX_SEARCH_TERMS = 16;
const ISSUE_ID_PATTERN = /^\d{1,20}$/;
const ISSUE_FIELDS =
  'summary,description,status,resolution,priority,assignee,project,updated';
const TICKET_FIELDS = `${ISSUE_FIELDS},creator,parent,labels,duedate,created`;
const CANCELED_PATTERN =
  /^(?:cancell?ed|won['’]?t (?:do|fix)|declined|rejected|duplicate|abandoned|cannot reproduce)$/i;

export interface JiraIssue {
  readonly id: string;
  readonly key: string;
  readonly url: string;
  readonly summary: string;
  readonly description: string | null;
  readonly status: string | null;
  readonly statusType: IssueStatusType | null;
  readonly priority: string | null;
  readonly assignee: string | null;
  readonly assigneeAvatarUrl: string | null;
  readonly project: string | null;
  readonly updatedAt: string;
}

export interface JiraPerson {
  readonly name: string;
  readonly email: string | null;
}

export interface JiraTicket {
  readonly issue: JiraIssue;
  readonly assignee: JiraPerson | null;
  readonly creator: JiraPerson | null;
  readonly parentKey: string | null;
  readonly labels: readonly string[];
  readonly dueDate: string | null;
  readonly createdAt: string | null;
}

export interface JiraRemoteLink {
  readonly url: string;
  readonly title: string | null;
  readonly source: string | null;
}

export interface JiraRequestScope {
  readonly transport: JiraTransport;
  readonly connection: JiraConnection;
  readonly redactionForms: readonly string[];
  readonly options?: JiraRequestOptions;
}

function text(value: unknown, forms: readonly string[]): string | null {
  return typeof value === 'string' && value.trim() !== ''
    ? redactJiraText(value, forms)
    : null;
}

function nameOf(value: unknown): unknown {
  return isJiraRecord(value) ? value.name : null;
}

export function jiraStatusType(
  status: unknown,
  resolution: unknown,
): IssueStatusType | null {
  if (!isJiraRecord(status) || !isJiraRecord(status.statusCategory))
    return null;
  const name = typeof status.name === 'string' ? status.name.trim() : '';
  switch (status.statusCategory.key) {
    case 'new':
      if (/^backlog$/i.test(name)) return 'backlog';
      return /^triage$/i.test(name) ? 'triage' : 'unstarted';
    case 'indeterminate':
      return 'started';
    case 'done':
      return [name, nameOf(resolution)].some(
        (reason) =>
          typeof reason === 'string' && CANCELED_PATTERN.test(reason.trim()),
      )
        ? 'canceled'
        : 'completed';
    default:
      return null;
  }
}

function avatarUrl(assignee: unknown): string | null {
  const urls = isJiraRecord(assignee) ? assignee.avatarUrls : null;
  const url = isJiraRecord(urls) ? urls['48x48'] : null;
  return typeof url === 'string' &&
    url.length <= 2_048 &&
    url.startsWith('https://')
    ? url
    : null;
}

function isoTimestamp(value: unknown): string {
  const date = new Date(typeof value === 'string' ? value : Number.NaN);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

function parseIssue(value: unknown, scope: JiraRequestScope): JiraIssue {
  const fields = isJiraRecord(value) ? value.fields : null;
  if (
    !isJiraRecord(value) ||
    !isJiraRecord(fields) ||
    typeof value.id !== 'string' ||
    !ISSUE_ID_PATTERN.test(value.id) ||
    typeof value.key !== 'string' ||
    !JIRA_ISSUE_KEY_PATTERN.test(value.key)
  )
    throw new JiraRequestError('unreachable');
  const forms = scope.redactionForms;
  const { assignee } = fields;
  const avatar = avatarUrl(assignee);
  return {
    id: value.id,
    key: value.key,
    url: jiraIssueUrl(scope.connection.site, value.key),
    summary: text(fields.summary, forms) ?? value.key,
    description: jiraDocumentToMarkdown(fields.description, (markdown) =>
      redactJiraText(markdown, forms),
    ),
    status: text(nameOf(fields.status), forms),
    statusType: jiraStatusType(fields.status, fields.resolution),
    priority: text(nameOf(fields.priority), forms),
    assignee: text(isJiraRecord(assignee) ? assignee.displayName : null, forms),
    assigneeAvatarUrl:
      avatar !== null && redactJiraText(avatar, forms) === avatar
        ? avatar
        : null,
    project: text(nameOf(fields.project), forms),
    updatedAt: isoTimestamp(fields.updated),
  };
}

async function requestIssue(
  scope: JiraRequestScope,
  key: string,
  fields: string,
): Promise<unknown> {
  if (!JIRA_ISSUE_KEY_PATTERN.test(key)) throw new JiraRequestError('notFound');
  return requestJira(
    scope.transport,
    scope.connection,
    `issue/${key}`,
    { fields },
    scope.options,
  );
}

export async function readJiraIssue(
  scope: JiraRequestScope,
  key: string,
): Promise<JiraIssue> {
  return parseIssue(await requestIssue(scope, key, ISSUE_FIELDS), scope);
}

function personOf(value: unknown, forms: readonly string[]): JiraPerson | null {
  if (!isJiraRecord(value)) return null;
  const name = text(value.displayName, forms);
  return name === null
    ? null
    : { name, email: text(value.emailAddress, forms) };
}

export async function readJiraTicket(
  scope: JiraRequestScope,
  key: string,
): Promise<JiraTicket> {
  const payload = await requestIssue(scope, key, TICKET_FIELDS);
  const issue = parseIssue(payload, scope);
  const fields =
    isJiraRecord(payload) && isJiraRecord(payload.fields) ? payload.fields : {};
  const forms = scope.redactionForms;
  const parent = isJiraRecord(fields.parent) ? fields.parent.key : null;
  return {
    issue,
    assignee: personOf(fields.assignee, forms),
    creator: personOf(fields.creator, forms),
    parentKey:
      typeof parent === 'string' && JIRA_ISSUE_KEY_PATTERN.test(parent)
        ? parent
        : null,
    labels: Array.isArray(fields.labels)
      ? fields.labels.flatMap((label) => text(label, forms) ?? [])
      : [],
    dueDate: text(fields.duedate, forms),
    createdAt: isoTimestamp(fields.created) || null,
  };
}

export async function readJiraRemoteLinks(
  scope: JiraRequestScope,
  key: string,
): Promise<{
  readonly links: readonly JiraRemoteLink[];
  readonly complete: boolean;
}> {
  const payload = await requestJira(
    scope.transport,
    scope.connection,
    `issue/${key}/remotelink`,
    {},
    scope.options,
  );
  if (!Array.isArray(payload)) throw new JiraRequestError('unreachable');
  const forms = scope.redactionForms;
  const links: JiraRemoteLink[] = [];
  let complete = true;
  for (const entry of payload) {
    const target = isJiraRecord(entry) ? entry.object : null;
    const url = isJiraRecord(target) ? target.url : null;
    if (
      !isJiraRecord(entry) ||
      !isJiraRecord(target) ||
      typeof url !== 'string' ||
      url.length > 4_096 ||
      redactJiraText(url, forms) !== url ||
      links.length >= MAX_REMOTE_LINKS
    ) {
      complete = false;
      continue;
    }
    links.push({
      url,
      title: text(target.title, forms),
      source: text(nameOf(entry.application), forms),
    });
  }
  return { links, complete };
}

const UNINDEXED_WORDS: ReadonlySet<string> = new Set(
  'a an and are as at be but by for if in into is it no not of on or such that the their then there these they this to was will with'.split(
    ' ',
  ),
);

export function jiraTextQuery(query: string): string | null {
  const words = query.normalize('NFC').match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  if (words.length === 0) return null;
  const indexed = words.filter(
    (word) => !UNINDEXED_WORDS.has(word.toLowerCase()),
  );
  const terms = (indexed.length > 0 ? indexed : words.slice(-1)).slice(
    0,
    MAX_SEARCH_TERMS,
  );
  return `${terms
    .map((term) => `text ~ "${term}*"`)
    .join(' AND ')} ORDER BY updated DESC`;
}

export async function searchJiraIssues(
  scope: JiraRequestScope,
  jql: string,
): Promise<readonly JiraIssue[]> {
  const payload = await requestJira(
    scope.transport,
    scope.connection,
    'search/jql',
    { jql, fields: ISSUE_FIELDS, maxResults: SEARCH_PAGE_SIZE },
    scope.options,
  );
  if (!isJiraRecord(payload) || !Array.isArray(payload.issues))
    throw new JiraRequestError('unreachable');
  return payload.issues.map((issue) => parseIssue(issue, scope));
}

export async function listJiraProjectKeys(
  scope: JiraRequestScope,
): Promise<readonly string[]> {
  const keys = new Set<string>();
  let startAt = 0;
  for (let page = 0; page < MAX_PROJECT_PAGES; page += 1) {
    const payload = await requestJira(
      scope.transport,
      scope.connection,
      'project/search',
      {
        startAt,
        maxResults: PROJECT_PAGE_SIZE,
        orderBy: 'key',
      },
      scope.options,
    );
    if (!isJiraRecord(payload) || !Array.isArray(payload.values))
      throw new JiraRequestError('unreachable');
    for (const project of payload.values) {
      const key: unknown = isJiraRecord(project) ? project.key : null;
      if (typeof key === 'string' && jiraProjectKeyOf(`${key}-1`) === key)
        keys.add(key);
    }
    startAt += payload.values.length;
    if (payload.isLast !== false || payload.values.length === 0) break;
  }
  return [...keys].sort();
}

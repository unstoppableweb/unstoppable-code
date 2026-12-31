import { ISSUE_TRACKER_CONNECTIONS_MAX } from './issue-tracker-descriptor';
import { JIRA_CLOUD_SITE_PATTERN } from './jira-issue-tracker';

export interface JiraConnection {
  readonly site: string;
  readonly email: string;
  readonly token: string;
  readonly linkHost: string | null;
}

const DOCUMENT_VERSION = 1;
const TOKEN_PATTERN = /^[\x21-\x7e]{8,4096}$/;
const EMAIL_PATTERN = /^[^\s:@]{1,256}@[^\s:@]{1,256}$/;

function hasExactly(
  value: unknown,
  names: readonly string[],
): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.keys(value).length === names.length &&
    Object.keys(value).every((name) => names.includes(name))
  );
}

function isText(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' && value.length > 0 && value.length <= maxLength
  );
}

function parseConnection(value: unknown): JiraConnection | null {
  if (!hasExactly(value, ['site', 'email', 'token', 'linkHost'])) return null;
  const { site, email, token, linkHost } = value;
  return typeof site === 'string' &&
    JIRA_CLOUD_SITE_PATTERN.test(site) &&
    isText(email, 512) &&
    isText(token, 4_096) &&
    (linkHost === null || isText(linkHost, 256))
    ? { site, email, token, linkHost }
    : null;
}

function parseDocument(value: unknown): readonly JiraConnection[] | null {
  if (
    !hasExactly(value, ['version', 'connections']) ||
    value.version !== DOCUMENT_VERSION
  )
    return null;
  const entries: unknown = value.connections;
  if (
    !Array.isArray(entries) ||
    entries.length === 0 ||
    entries.length > ISSUE_TRACKER_CONNECTIONS_MAX
  )
    return null;
  const connections = entries.map(parseConnection);
  return connections.every((connection) => connection !== null)
    ? connections
    : null;
}

export function encodeJiraConnections(
  connections: readonly JiraConnection[],
): string {
  const document = {
    version: DOCUMENT_VERSION,
    connections: connections.map(({ site, email, token, linkHost }) => ({
      site,
      email,
      token,
      linkHost,
    })),
  };
  if (parseDocument(document) === null)
    throw new Error('These Jira connections can’t be saved.');
  return JSON.stringify(document);
}

function parseText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

export function decodeJiraConnections(
  text: string,
): readonly JiraConnection[] | null {
  return parseDocument(parseText(text));
}

export function isNewerJiraConnectionsDocument(text: string): boolean {
  const value = parseText(text);
  return (
    typeof value === 'object' &&
    value !== null &&
    'version' in value &&
    typeof value.version === 'number' &&
    value.version > DOCUMENT_VERSION
  );
}

export function isJiraCredentialShape({
  email,
  token,
}: Pick<JiraConnection, 'email' | 'token'>): {
  readonly email: boolean;
  readonly token: boolean;
} {
  return { email: EMAIL_PATTERN.test(email), token: TOKEN_PATTERN.test(token) };
}

export function jiraBasicCredential({ email, token }: JiraConnection): string {
  const bytes = new TextEncoder().encode(`${email}:${token}`);
  return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''));
}

export function jiraRedactionForms(
  connections: readonly JiraConnection[],
): readonly string[] {
  const forms = connections.flatMap((connection) => [
    connection.token,
    JSON.stringify(connection.token).slice(1, -1),
    encodeURIComponent(connection.token),
    jiraBasicCredential(connection),
  ]);
  return [...new Set(forms)]
    .filter((form) => form.length > 0)
    .sort((left, right) => right.length - left.length);
}

export function runSecretRedactionValues(value: string): readonly string[] {
  const connections = value.startsWith('{')
    ? decodeJiraConnections(value)
    : null;
  return connections === null
    ? [value]
    : [value, ...jiraRedactionForms(connections)];
}

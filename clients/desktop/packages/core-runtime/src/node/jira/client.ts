import {
  isJiraCredentialShape,
  jiraBasicCredential,
  jiraRedactionForms,
  type JiraConnection,
} from '@canopy/protocol/canopy-core/core/integration/jira-connections-document';
import { JIRA_CLOUD_SITE_PATTERN } from '@canopy/protocol/canopy-core/core/integration/jira-issue-tracker';

const REQUEST_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const REDACTED = '[redacted]';
const JSON_CONTENT_TYPE_PATTERN =
  /^application\/(?:[\w.+-]+\+)?json\s*(?:;|$)/i;
const LINK_HOST_PATTERN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;
const LOOPBACK_ENDPOINT_PATTERN =
  /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?(?:\/|$)/;
const FAILED_LOGIN_PATTERN = /AUTHENTICATED_FAILED|AUTHENTICATION_DENIED/;

export type { JiraConnection };

export type JiraFailureKind =
  | 'notConnected'
  | 'credentialStale'
  | 'unauthorized'
  | 'forbidden'
  | 'notFound'
  | 'rateLimited'
  | 'unreachable'
  | 'deadlineExceeded';

const FAILURE_TEXT: Readonly<Record<JiraFailureKind, string>> = {
  notConnected: 'isn’t connected',
  credentialStale: 'has a saved token that must be loaded again',
  unauthorized: 'rejected the saved API token',
  forbidden: 'refused access',
  notFound: 'has no such issue, or this account can’t see it',
  rateLimited: 'is rate limiting requests',
  unreachable: 'couldn’t be reached',
  deadlineExceeded: 'took too long to answer',
};

export class JiraRequestError extends Error {
  override readonly name = 'JiraRequestError';
  constructor(
    readonly kind: JiraFailureKind,
    readonly retryAfterMs: number | null = null,
  ) {
    super(`Jira ${FAILURE_TEXT[kind]}.`);
  }
}

export interface JiraTransport {
  readonly send: typeof fetch;
  readonly endpoint?: string;
  readonly isBlockedByEgress?: (url: string) => Promise<boolean>;
  readonly isBlockedByEgressSync?: (url: string) => boolean;
  readonly timeoutMs?: number;
}

export interface JiraRequestOptions {
  readonly admit?: (send: () => Promise<Response>) => Promise<Response>;
  readonly signal?: AbortSignal;
  readonly deadlineAtMs?: number;
}

export type JiraQuery = Readonly<Record<string, string | number>>;

export function isJiraRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function redactJiraText(text: string, forms: readonly string[]): string {
  return forms.reduce((out, form) => out.split(form).join(REDACTED), text);
}

function requestUrl(
  transport: JiraTransport,
  site: string,
  path: string,
  query: JiraQuery,
): string {
  if (
    !JIRA_CLOUD_SITE_PATTERN.test(site) ||
    (transport.endpoint !== undefined &&
      !LOOPBACK_ENDPOINT_PATTERN.test(transport.endpoint))
  )
    throw new JiraRequestError('unreachable');
  const base =
    transport.endpoint === undefined
      ? `https://${site}`
      : `${transport.endpoint.replace(/\/+$/, '')}/${site}`;
  const url = new URL(`${base}/rest/api/3/${path}`);
  for (const [name, value] of Object.entries(query))
    url.searchParams.set(name, String(value));
  return url.href;
}

function retryAfterMs(response: Response): number | null {
  const header = response.headers.get('retry-after');
  const milliseconds = header === null ? Number.NaN : Number(header) * 1_000;
  return Number.isFinite(milliseconds) && milliseconds > 0
    ? milliseconds
    : null;
}

function statusFailure(status: number): JiraFailureKind {
  switch (status) {
    case 401:
      return 'unauthorized';
    case 403:
      return 'forbidden';
    case 404:
      return 'notFound';
    case 429:
      return 'rateLimited';
    default:
      return 'unreachable';
  }
}

async function readBody(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new JiraRequestError('unreachable');
    }
    text += decoder.decode(value, { stream: true });
  }
}

export async function requestJira(
  transport: JiraTransport,
  connection: JiraConnection,
  path: string,
  query: JiraQuery = {},
  options: JiraRequestOptions = {},
): Promise<unknown> {
  const shape = isJiraCredentialShape(connection);
  if (!shape.token || !shape.email) throw new JiraRequestError('unauthorized');
  const url = requestUrl(transport, connection.site, path, query);
  if (await transport.isBlockedByEgress?.(url))
    throw new JiraRequestError('unreachable');
  options.signal?.throwIfAborted();
  const remainingMs =
    options.deadlineAtMs === undefined
      ? Number.POSITIVE_INFINITY
      : options.deadlineAtMs - Date.now();
  if (remainingMs <= 0) throw new JiraRequestError('deadlineExceeded');
  const timeoutMs = transport.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const signal = AbortSignal.any([
    AbortSignal.timeout(Math.min(timeoutMs, remainingMs)),
    ...(options.signal ? [options.signal] : []),
  ]);
  const send = (): Promise<Response> => {
    if (transport.isBlockedByEgressSync?.(url))
      throw new JiraRequestError('unreachable');
    return transport.send(url, {
      headers: {
        authorization: `Basic ${jiraBasicCredential(connection)}`,
        accept: 'application/json',
      },
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      signal,
    });
  };
  let response: Response | undefined;
  try {
    response = await (options.admit ? options.admit(send) : send());
    if (
      FAILED_LOGIN_PATTERN.test(
        response.headers.get('x-seraph-loginreason') ?? '',
      )
    )
      throw new JiraRequestError('unauthorized');
    if (!response.ok)
      throw new JiraRequestError(
        statusFailure(response.status),
        retryAfterMs(response),
      );
    if (
      !JSON_CONTENT_TYPE_PATTERN.test(
        response.headers.get('content-type') ?? '',
      )
    )
      throw new JiraRequestError('unreachable');
    const payload: unknown = JSON.parse(await readBody(response));
    return payload;
  } catch (error) {
    if (response?.body && !response.body.locked)
      await Promise.allSettled([response.body.cancel()]);
    options.signal?.throwIfAborted();
    if (error instanceof JiraRequestError) throw error;
    throw new JiraRequestError(
      remainingMs <= timeoutMs && signal.aborted
        ? 'deadlineExceeded'
        : 'unreachable',
    );
  }
}

export async function readJiraAccount(
  transport: JiraTransport,
  connection: JiraConnection,
  options?: JiraRequestOptions,
): Promise<{ readonly displayName: string | null }> {
  const account = await requestJira(
    transport,
    connection,
    'myself',
    {},
    options,
  ).catch((error: unknown) => {
    throw error instanceof JiraRequestError && error.kind === 'notFound'
      ? new JiraRequestError('unreachable')
      : error;
  });
  if (!isJiraRecord(account) || typeof account.accountId !== 'string')
    throw new JiraRequestError('unreachable');
  const { displayName } = account;
  return {
    displayName:
      typeof displayName === 'string' &&
      redactJiraText(displayName, jiraRedactionForms([connection])) ===
        displayName
        ? displayName
        : null,
  };
}

export async function readJiraLinkHost(
  transport: JiraTransport,
  connection: JiraConnection,
  options?: JiraRequestOptions,
): Promise<string | null> {
  const server = await requestJira(
    transport,
    connection,
    'serverInfo',
    {},
    options,
  );
  if (!isJiraRecord(server)) throw new JiraRequestError('unreachable');
  const { displayUrl } = server;
  if (typeof displayUrl !== 'string' || !URL.canParse(displayUrl)) return null;
  const { protocol, hostname, port } = new URL(displayUrl);
  return protocol === 'https:' &&
    port === '' &&
    hostname !== connection.site &&
    LINK_HOST_PATTERN.test(hostname)
    ? hostname
    : null;
}

export async function withConfirmedJiraToken<T>(
  transport: JiraTransport,
  connection: JiraConnection,
  read: () => Promise<T>,
  isInconclusive: (result: T) => boolean,
  options?: JiraRequestOptions,
): Promise<T> {
  let result: T;
  try {
    result = await read();
  } catch (error) {
    if (error instanceof JiraRequestError && error.kind === 'notFound')
      await readJiraAccount(transport, connection, options);
    throw error;
  }
  if (isInconclusive(result))
    await readJiraAccount(transport, connection, options);
  return result;
}

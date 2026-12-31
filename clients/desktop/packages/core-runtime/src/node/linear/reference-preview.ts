import { createHash } from 'node:crypto';
import {
  LINEAR_ISSUE_IDENTIFIER_PATTERN,
  LINEAR_ISSUE_TITLE_MAX_CODE_POINTS,
  LINEAR_TEAM_KEY_PATTERN,
  isLinearAvatarUrl,
  isLinearStatusType,
  type LinearIssuePreview,
  type LinearIssuePreviewRequest,
  type LinearIssuePreviewResult,
  type LinearTeamKeysResult,
} from '@canopy/protocol/reference-previews';
import type { LinearTokenAdmit } from './search-issues';
import { LINEAR_GRAPHQL_ENDPOINT } from './validate-api-token';

/*
 * CAN-9907 L0: the Linear reference-preview reader behind
 * `core.integration.resource.get` (issues) and `.resource.list` (team keys),
 * moved from Electron main so core-daemon reads Linear with its own copy of
 * the token. Safety, as main's helper had it: fixed GraphQL documents with
 * data only in variables, inputs checked before any request, the key only in
 * `Authorization`, response bytes capped, shapes checked, and no key or body
 * kept in an error.
 */

const REQUEST_TIMEOUT_MS = 20_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const TEAM_PAGE_SIZE = 250;
// 5,000 teams; a larger catalog fails closed rather than publishing a prefix.
const MAX_TEAM_PAGES = 20;
const MAX_CURSOR_LENGTH = 512;
const TEAM_KEYS_FRESH_MS = 5 * 60 * 1000;
const TEAM_KEYS_RETRY_MS = 60 * 1000;
const MAX_DESCRIPTION_SOURCE = 4_000;
const MAX_DESCRIPTION_EXCERPT = 280;
const MAX_FIELD = 200;
const ISSUE_URL_RE = /^https:\/\/linear\.app\/([^/]+)\/issue\//i;
const API_KEY_PATTERN = /^[\x21-\x7e]{1,512}$/;
const JSON_CONTENT_TYPE_PATTERN =
  /^application\/(?:[\w.+-]+\+)?json\s*(?:;|$)/i;
// eslint-disable-next-line no-control-regex -- cursors containing controls are rejected.
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f-\u009f]/;

// Keep these selections byte-for-byte aligned with the reference-preview
// contract. Field and argument names follow the current Linear GraphQL schema.
const ISSUE_PREVIEW_QUERY = `query referencePreviewIssue($id: String!) {
  issue(id: $id) {
    identifier
    title
    description
    url
    updatedAt
    state { name type }
    assignee { displayName name avatarUrl }
    project { name }
  }
}`;

// Cursor pagination uses Linear's first/after/pageInfo convention.
const TEAM_KEYS_QUERY = `query referencePreviewTeams($first: Int!, $after: String) {
  teams(first: $first, after: $after) {
    nodes { key }
    pageInfo { hasNextPage endCursor }
  }
}`;

export type LinearPreviewErrorType =
  | 'authentication'
  | 'forbidden'
  | 'feature_not_accessible'
  | 'invalid_input'
  | 'ratelimited'
  | 'network'
  | 'internal'
  | 'unknown';

/** The only error the transport throws; it keeps no provider or request data. */
export class LinearPreviewRequestError extends Error {
  override readonly name = 'LinearPreviewRequestError';
  constructor(
    readonly type: LinearPreviewErrorType,
    readonly retryAfterMs: number | null,
    /** True only when Linear names a missing entity in an error message. */
    readonly notFound: boolean,
  ) {
    super(`Linear reference preview request failed (${type})`);
  }
}

export interface LinearIssuePreviewNode {
  readonly identifier: string | null;
  readonly title: string | null;
  readonly description: string | null;
  readonly url: string | null;
  readonly updatedAt: string | null;
  readonly state: {
    readonly name: string | null;
    readonly type: string | null;
  } | null;
  readonly assignee: {
    readonly displayName: string | null;
    readonly name: string | null;
    readonly avatarUrl: string | null;
  } | null;
  readonly project: { readonly name: string | null } | null;
}

/** The token one read uses, and the admission its request runs under. */
export interface LinearPreviewCredential {
  readonly token: string;
  readonly admit: LinearTokenAdmit;
}

export interface LinearPreviewTransport {
  requestIssue(
    credential: LinearPreviewCredential,
    identifier: string,
  ): Promise<LinearIssuePreviewNode | null>;
  requestTeamKeys(credential: LinearPreviewCredential): Promise<string[]>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readNullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function readRetryAfter(response: Response): number | null {
  // A numeric Retry-After is Linear's documented rate-limit retry delay.
  const value = response.headers.get('retry-after');
  if (value === null) return null;
  const milliseconds = Number(value) * 1_000;
  return Number.isFinite(milliseconds) && milliseconds > 0
    ? milliseconds
    : null;
}

function statusErrorType(status: number): LinearPreviewErrorType {
  if (status === 403) return 'forbidden';
  if (status === 429) return 'ratelimited';
  if (status >= 400 && status < 500) return 'authentication';
  if (status === 500) return 'internal';
  if (status >= 500 && status < 600) return 'network';
  return 'unknown';
}

// The first GraphQL error decides before the HTTP fallback, as Linear's SDK
// classifies it; Linear's documented RATELIMITED code is an extra.
function graphqlErrorType(error: unknown): LinearPreviewErrorType {
  const extensions =
    isRecord(error) && isRecord(error.extensions) ? error.extensions : null;
  if (extensions?.code === 'RATELIMITED') return 'ratelimited';
  switch (extensions?.type) {
    case 'authentication error':
      return 'authentication';
    case 'forbidden':
      return 'forbidden';
    case 'feature not accessible':
      return 'feature_not_accessible';
    case 'invalid input':
      return 'invalid_input';
    case 'ratelimited':
      return 'ratelimited';
    case 'network error':
      return 'network';
    case 'internal error':
      return 'internal';
    default:
      return 'unknown';
  }
}

function hasEntityNotFound(errors: readonly unknown[]): boolean {
  return errors.some((error) => {
    if (!isRecord(error)) return false;
    const extensions = isRecord(error.extensions) ? error.extensions : null;
    return [error.message, extensions?.userPresentableMessage].some(
      (text) => typeof text === 'string' && /entity not found/i.test(text),
    );
  });
}

async function readBoundedBody(
  response: Response,
  signal: AbortSignal,
): Promise<Uint8Array | null> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      if (signal.aborted) return null;
      const step = await reader.read();
      if (step.done) break;
      total += step.value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(step.value);
    }
  } catch {
    return null;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * The reader's Linear requests, sent by the host's `send` under the token's
 * admission and egress checks. Nothing a caller passes can choose the
 * document or the endpoint.
 */
export function createLinearPreviewTransport(options: {
  readonly send: typeof fetch;
  readonly endpoint?: string;
  readonly isBlockedByEgress?: (endpoint: string) => Promise<boolean>;
  readonly isBlockedByEgressSync?: (endpoint: string) => boolean;
  readonly timeoutMs?: number;
}): LinearPreviewTransport {
  const endpoint = options.endpoint ?? LINEAR_GRAPHQL_ENDPOINT;
  const request = async (
    credential: LinearPreviewCredential,
    query: string,
    variables: Readonly<Record<string, string | number | null>>,
  ): Promise<Record<string, unknown>> => {
    if (!API_KEY_PATTERN.test(credential.token))
      throw new LinearPreviewRequestError('invalid_input', null, false);
    if (await options.isBlockedByEgress?.(endpoint))
      throw new LinearPreviewRequestError('network', null, false);
    const signal = AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS);
    let response: Response;
    try {
      const admitted = await credential.admit(() => {
        if (options.isBlockedByEgressSync?.(endpoint))
          throw new LinearPreviewRequestError('network', null, false);
        // Linear's GraphQL endpoint accepts the API key raw in Authorization.
        return options.send(endpoint, {
          method: 'POST',
          headers: {
            authorization: credential.token,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: JSON.stringify({ query, variables }),
          redirect: 'error',
          credentials: 'omit',
          cache: 'no-store',
          signal,
        });
      });
      // A refused admission: the copy changed or the vault closed under it.
      if (admitted.kind !== 'admitted')
        throw new LinearPreviewRequestError('network', null, false);
      response = await admitted.value;
    } catch (error) {
      if (error instanceof LinearPreviewRequestError) throw error;
      throw new LinearPreviewRequestError('network', null, false);
    }
    const retryAfterMs = readRetryAfter(response);
    const body = await readBoundedBody(response, signal);
    if (body === null)
      throw new LinearPreviewRequestError(
        response.status >= 500 && response.status <= 599
          ? 'network'
          : 'unknown',
        retryAfterMs,
        false,
      );
    let payload: unknown = null;
    const contentType = response.headers.get('content-type');
    if (contentType !== null && JSON_CONTENT_TYPE_PATTERN.test(contentType)) {
      try {
        payload = JSON.parse(
          new TextDecoder('utf-8', { fatal: true }).decode(body),
        );
      } catch {
        payload = null;
      }
    }
    const errors = isRecord(payload) ? payload.errors : null;
    if (Array.isArray(errors) && errors.length > 0)
      throw new LinearPreviewRequestError(
        graphqlErrorType(errors[0]),
        retryAfterMs,
        hasEntityNotFound(errors),
      );
    if (!response.ok)
      throw new LinearPreviewRequestError(
        statusErrorType(response.status),
        retryAfterMs,
        false,
      );
    const data = isRecord(payload) ? payload.data : null;
    if (!isRecord(data))
      throw new LinearPreviewRequestError('unknown', retryAfterMs, false);
    return data;
  };
  return {
    async requestIssue(credential, identifier) {
      if (!LINEAR_ISSUE_IDENTIFIER_PATTERN.test(identifier))
        throw new LinearPreviewRequestError('invalid_input', null, false);
      const data = await request(credential, ISSUE_PREVIEW_QUERY, {
        id: identifier,
      });
      return readPreviewNode(data.issue);
    },
    async requestTeamKeys(credential) {
      const keys: string[] = [];
      let after: string | null = null;
      for (let page = 0; page < MAX_TEAM_PAGES; page += 1) {
        const parsed = readTeamPage(
          await request(credential, TEAM_KEYS_QUERY, {
            first: TEAM_PAGE_SIZE,
            after,
          }),
        );
        if (!parsed)
          throw new LinearPreviewRequestError('unknown', null, false);
        keys.push(...parsed.keys);
        if (parsed.next === null) return keys;
        after = parsed.next;
      }
      throw new LinearPreviewRequestError('unknown', null, false);
    },
  };
}

function readPreviewNode(value: unknown): LinearIssuePreviewNode | null {
  if (!isRecord(value)) return null;
  return {
    identifier: readNullableString(value.identifier),
    title: readNullableString(value.title),
    description: readNullableString(value.description),
    url: readNullableString(value.url),
    updatedAt: readNullableString(value.updatedAt),
    state: isRecord(value.state)
      ? {
          name: readNullableString(value.state.name),
          type: readNullableString(value.state.type),
        }
      : null,
    assignee: isRecord(value.assignee)
      ? {
          displayName: readNullableString(value.assignee.displayName),
          name: readNullableString(value.assignee.name),
          avatarUrl: readNullableString(value.assignee.avatarUrl),
        }
      : null,
    project: isRecord(value.project)
      ? { name: readNullableString(value.project.name) }
      : null,
  };
}

function readTeamPage(
  data: Record<string, unknown>,
): { readonly keys: string[]; readonly next: string | null } | null {
  const teams = data.teams;
  if (!isRecord(teams) || !Array.isArray(teams.nodes)) return null;
  const pageInfo = teams.pageInfo;
  if (!isRecord(pageInfo) || typeof pageInfo.hasNextPage !== 'boolean')
    return null;
  let next: string | null = null;
  if (pageInfo.hasNextPage) {
    const cursor: unknown = pageInfo.endCursor;
    if (
      typeof cursor !== 'string' ||
      cursor.length === 0 ||
      cursor.length > MAX_CURSOR_LENGTH ||
      CONTROL_CHARACTER_PATTERN.test(cursor)
    )
      return null;
    next = cursor;
  }
  const keys: string[] = [];
  const nodes: unknown[] = teams.nodes;
  for (const node of nodes) {
    const key: unknown = isRecord(node) ? node.key : null;
    if (typeof key === 'string') keys.push(key);
  }
  return { keys, next };
}

/**
 * The opaque reference-preview scope of a Canopy account and Linear token:
 * the same value wherever it is derived, so Electron main's scope channel and
 * core-daemon's reads agree.
 */
export function deriveLinearPreviewScope(
  accountId: string,
  token: string,
): string {
  return createHash('sha256')
    .update(`reference-preview\0${accountId}\0${token}`)
    .digest('base64url')
    .slice(0, 24);
}

/** Collapses whitespace and bounds by code point; a cut ends with `…`. */
function boundedText(value: unknown, max = MAX_FIELD): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  if (!text) return null;
  const codePoints = Array.from(text);
  return codePoints.length > max
    ? `${codePoints
        .slice(0, max - 1)
        .join('')
        .trimEnd()}…`
    : text;
}

/** Markdown to a short plain-text excerpt; never rendered as HTML. */
function descriptionExcerpt(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return boundedText(
    value
      .slice(0, MAX_DESCRIPTION_SOURCE)
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/<[^>]*>/g, ' ')
      .replace(/[`*_~#>|]/g, ''),
    MAX_DESCRIPTION_EXCERPT,
  );
}

function nestedName(
  value: {
    readonly name: string | null;
    readonly displayName?: string | null;
  } | null,
): string | null {
  if (!value) return null;
  return boundedText(value.displayName) ?? boundedText(value.name);
}

function toPreview(
  node: LinearIssuePreviewNode | null,
  request: LinearIssuePreviewRequest,
): LinearIssuePreview | null {
  if (!node) return null;
  const identifier = boundedText(node.identifier, 32);
  const title = boundedText(node.title, LINEAR_ISSUE_TITLE_MAX_CODE_POINTS);
  const url = typeof node.url === 'string' ? node.url : '';
  const workspace = ISSUE_URL_RE.exec(url)?.[1]?.toLowerCase();
  // A token belongs to one workspace: a URL naming another workspace must not
  // preview this workspace's issue that shares its identifier.
  if (
    !identifier ||
    !title ||
    !workspace ||
    url.length > 2_048 ||
    (request.workspaceSlug !== undefined && workspace !== request.workspaceSlug)
  )
    return null;
  return {
    identifier,
    title,
    url,
    description: descriptionExcerpt(node.description),
    status: nestedName(node.state),
    statusType: isLinearStatusType(node.state?.type) ? node.state.type : null,
    assignee: nestedName(node.assignee),
    assigneeAvatarUrl: isLinearAvatarUrl(node.assignee?.avatarUrl)
      ? node.assignee.avatarUrl
      : null,
    project: nestedName(node.project),
    updatedAt: typeof node.updatedAt === 'string' ? node.updatedAt : '',
  };
}

function issueFailure(error: unknown, scope: string): LinearIssuePreviewResult {
  if (!(error instanceof LinearPreviewRequestError))
    return { status: 'failed' };
  switch (error.type) {
    case 'authentication':
      return { status: 'disconnected' };
    case 'forbidden':
    case 'feature_not_accessible':
    case 'invalid_input':
      return { status: 'unavailable', scope };
    case 'ratelimited':
      return { status: 'rate-limited', retryAfterMs: error.retryAfterMs };
    default:
      return error.notFound
        ? { status: 'unavailable', scope }
        : { status: 'failed' };
  }
}

export interface LinearReferencePreviewReaderDeps {
  /** The token in use and its admission; `null` when none is usable. */
  readonly resolveCredential: () => Promise<LinearPreviewCredential | null>;
  /** The Canopy account the scope binds; `''` when signed out. */
  readonly resolveAccountId: () => Promise<string>;
  readonly transport: LinearPreviewTransport;
  readonly now?: () => number;
}

export interface LinearReferencePreviewReader {
  readScope(): Promise<string | null>;
  readIssue(
    request: LinearIssuePreviewRequest,
  ): Promise<LinearIssuePreviewResult>;
  readTeamKeys(): Promise<LinearTeamKeysResult>;
}

/**
 * One reader per host, shared by every caller so they share its revocation
 * hold-back, issue coalescing and five-minute team-key catalog.
 */
export function createLinearReferencePreviewReader(
  deps: LinearReferencePreviewReaderDeps,
): LinearReferencePreviewReader {
  const now = deps.now ?? Date.now;
  // A credential Linear rejected reads as disconnected for one freshness
  // window, so no caller sends it again until the key changes (a new scope)
  // or the window passes.
  const revokedUntil = new Map<string, number>();
  let teamKeys: {
    scope: string;
    result: LinearTeamKeysResult | null;
    pending: Promise<LinearTeamKeysResult> | null;
    retryAt: number;
  } | null = null;
  const markRevoked = (scope: string): void => {
    revokedUntil.set(scope, now() + TEAM_KEYS_FRESH_MS);
    if (teamKeys?.scope === scope) teamKeys = null;
  };

  const resolveScope = async (): Promise<
    (LinearPreviewCredential & { readonly scope: string }) | null
  > => {
    // The token is read last, so a sign-out during the account lookup is seen.
    const accountId = await deps.resolveAccountId().catch(() => '');
    const credential = await deps.resolveCredential();
    const token = credential?.token.trim() ?? '';
    if (!credential || !token) return null;
    const scope = deriveLinearPreviewScope(accountId, token);
    const until = revokedUntil.get(scope);
    if (until !== undefined) {
      if (now() < until) return null;
      revokedUntil.delete(scope);
    }
    return { token, admit: credential.admit, scope };
  };

  const issueReads = new Map<string, Promise<LinearIssuePreviewResult>>();

  const fetchTeamKeys = async (
    identity: LinearPreviewCredential & { readonly scope: string },
  ): Promise<LinearTeamKeysResult> => {
    try {
      const keys = new Set<string>();
      for (const rawKey of await deps.transport.requestTeamKeys(identity)) {
        const key = rawKey.trim().toUpperCase();
        if (LINEAR_TEAM_KEY_PATTERN.test(key)) keys.add(key);
      }
      return {
        status: 'ok',
        scope: identity.scope,
        keys: Array.from(keys).sort(),
        fetchedAt: now(),
      };
    } catch (error: unknown) {
      if (!(error instanceof LinearPreviewRequestError))
        return { status: 'failed', scope: identity.scope };
      if (error.type === 'authentication') {
        markRevoked(identity.scope);
        return { status: 'disconnected' };
      }
      if (error.type === 'ratelimited')
        return {
          status: 'rate-limited',
          scope: identity.scope,
          retryAfterMs: error.retryAfterMs,
        };
      return { status: 'failed', scope: identity.scope };
    }
  };

  return {
    readScope: async () => (await resolveScope())?.scope ?? null,
    readIssue: async (request) => {
      const identity = await resolveScope();
      if (!identity) return { status: 'disconnected' };
      const key = `${identity.scope}\0${request.workspaceSlug ?? ''}\0${request.identifier}`;
      const existing = issueReads.get(key);
      if (existing) return existing;
      const read = (async (): Promise<LinearIssuePreviewResult> => {
        try {
          const preview = toPreview(
            await deps.transport.requestIssue(identity, request.identifier),
            request,
          );
          return preview
            ? { status: 'ok', scope: identity.scope, preview }
            : { status: 'unavailable', scope: identity.scope };
        } catch (error: unknown) {
          const result = issueFailure(error, identity.scope);
          if (result.status === 'disconnected') markRevoked(identity.scope);
          return result;
        }
      })().finally(() => issueReads.delete(key));
      issueReads.set(key, read);
      return read;
    },
    // One catalog per credential: fresh for five minutes, coalesced while
    // loading, and held back during a retry cooldown.
    readTeamKeys: async () => {
      const identity = await resolveScope();
      if (!identity) {
        teamKeys = null;
        return { status: 'disconnected' };
      }
      if (teamKeys?.scope !== identity.scope)
        teamKeys = {
          scope: identity.scope,
          result: null,
          pending: null,
          retryAt: 0,
        };
      const entry = teamKeys;
      const at = now();
      if (entry.pending) return entry.pending;
      if (
        entry.result?.status === 'ok' &&
        at - entry.result.fetchedAt < TEAM_KEYS_FRESH_MS
      )
        return entry.result;
      if (entry.result && entry.result.status !== 'ok' && at < entry.retryAt)
        return entry.result.status === 'rate-limited'
          ? { ...entry.result, retryAfterMs: entry.retryAt - at }
          : entry.result;
      const pending = fetchTeamKeys(identity).then((result) => {
        if (teamKeys !== entry) return result;
        entry.pending = null;
        entry.result = result.status === 'disconnected' ? null : result;
        entry.retryAt =
          result.status === 'rate-limited'
            ? now() + (result.retryAfterMs ?? TEAM_KEYS_RETRY_MS)
            : now() + TEAM_KEYS_RETRY_MS;
        return result;
      });
      entry.pending = pending;
      return pending;
    },
  };
}

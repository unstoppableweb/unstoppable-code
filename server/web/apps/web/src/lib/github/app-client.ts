// ---------------------------------------------------------------------------
// GitHub App client (CAN-405).
//
// Mints installation access tokens for the existing "Unstoppable Code" GitHub
// App and reads authoritative pull-request data. Used by telemetry ingest to
// override client-supplied PR fields when an org has connected the app, and by
// the org-settings connect flow to verify the installation.
//
// Ingest reads are best-effort: callers fall back to client-supplied data on
// error. Installation verification fails closed during the connect flow.
//
// Token minting uses a raw RS256 JWT (node:crypto) plus `fetch` rather than a
// new Octokit auth dependency — a single PR GET needs nothing heavier.
// ---------------------------------------------------------------------------

import { createSign } from 'node:crypto';
import {
  GITHUB_REPOSITORY_DESCRIPTION_MAX_LENGTH,
  GITHUB_REPOSITORY_VISIBILITIES,
  type GitHubRepositoryVisibility as RepositoryVisibility,
} from '@/lib/cloud/cloud-repository-contracts';
import { loggerFor } from '@/lib/logger';
import {
  isCanonicalGitHubId,
  type GitHubRepositoryCreationCapabilityState,
} from './cloud-connection-contracts';
import { isGitHubOwnerLogin, isGitHubRepositoryName } from './repository-url';

const GITHUB_API_BASE = 'https://api.github.com';
const GITHUB_API_VERSION = '2022-11-28';

/** App JWT lifetime; GitHub caps this at 10 minutes. */
const APP_JWT_TTL_SECONDS = 9 * 60;
/** Skew applied to `iat` to tolerate minor clock drift against GitHub. */
const APP_JWT_CLOCK_SKEW_SECONDS = 30;
/** Refresh an installation token this long before its real expiry. */
const INSTALLATION_TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;

/**
 * Installation-wide reads use only the permissions needed for PR and repository
 * data. Provenance comment writes use a separate repository-scoped token.
 */
export const INSTALLATION_TOKEN_PERMISSIONS = {
  metadata: 'read',
  pull_requests: 'read',
} as const;

const COMMENT_TOKEN_PERMISSIONS = {
  metadata: 'read',
  pull_requests: 'write',
} as const;

type InstallationTokenPermissions = Readonly<Record<string, 'read' | 'write'>>;

async function requestInstallationToken(
  installationId: number,
  appJwt: string,
  permissions: InstallationTokenPermissions,
  repositories?: string[],
): Promise<Response> {
  return githubFetch(
    `/app/installations/${installationId}/access_tokens`,
    `Bearer ${appJwt}`,
    {
      method: 'POST',
      body: repositories ? { permissions, repositories } : { permissions },
    },
  );
}

/** Per-request network timeout for GitHub calls. */
const GITHUB_REQUEST_TIMEOUT_MS = 5_000;

/**
 * The repository create POST's own deadline. An `auto_init` create can take
 * well over the shared timeout, and a create cut off by it is ambiguous (the
 * user must import the repository by hand). It stays well under the 60 s
 * creation lease, which is renewed right before the POST.
 */
const GITHUB_REPOSITORY_CREATE_TIMEOUT_MS = 30_000;

/**
 * The pull request review POST's own deadline. A review with many inline
 * comments can take well over the shared timeout, and a review cut off by it
 * may still exist, so the publisher treats a timeout as an unknown outcome.
 */
const GITHUB_REVIEW_CREATE_TIMEOUT_MS = 20_000;

/** Normalized authoritative pull-request data read from GitHub. */
export interface GitHubPullRequest {
  /** Raw GitHub state: `open` or `closed`. */
  state: 'open' | 'closed';
  merged: boolean;
  mergedAt: string | null;
  /** PR open instant (`created_at`). */
  openedAt: string | null;
  additions: number | null;
  deletions: number | null;
  changedFiles: number | null;
  draft: boolean;
}

/** Components parsed from a GitHub PR URL. */
export interface ParsedPrUrl {
  owner: string;
  repo: string;
  prNumber: number;
}

interface GitHubAppConfig {
  appId: string;
  privateKey: string;
}

interface CachedInstallationToken {
  token: string;
  /** Epoch ms at which the cached token should no longer be reused. */
  refreshAtMs: number;
}

// Process-local installation-token cache. This is effective only on
// long-lived server processes; in serverless/multi-instance deployments each
// invocation may start with a cold module, so the cache hit rate is low and
// concurrent cold callers can each mint a token. That is acceptable here:
// minting is cheap relative to ingest and well within GitHub's rate limits.
const installationTokenCache = new Map<number, CachedInstallationToken>();
const commentTokenCache = new Map<string, CachedInstallationToken>();

function readGitHubAppSlug(): string | null {
  const slug = process.env.GITHUB_APP_SLUG?.trim() ?? '';
  return slug.length > 0 ? slug : null;
}

/**
 * Registered slug for the GitHub App, used to build install URLs. No code
 * default (CAN-7958): Helm sets it per environment, and the boot check warns
 * when the App is configured without it.
 */
export function getGitHubAppSlug(): string {
  const slug = readGitHubAppSlug();
  if (slug === null) {
    throw new Error('GITHUB_APP_SLUG is not set for the configured GitHub App');
  }
  return slug;
}

/**
 * Whether the runtime is configured with GitHub App credentials. When false,
 * org GitHub connections cannot be exercised and callers must fall back.
 */
export function isGitHubAppConfigured(): boolean {
  return readAppConfig() !== null;
}

function readAppConfig(): GitHubAppConfig | null {
  const appId = process.env.GITHUB_APP_ID;
  const privateKeyRaw = process.env.GITHUB_APP_PRIVATE_KEY;
  if (!appId || !privateKeyRaw) {
    return null;
  }
  // Allow the PEM to be provided with literal "\n" escapes (common in env-var
  // transport) as well as real newlines.
  const privateKey = privateKeyRaw.includes('\\n')
    ? privateKeyRaw.replace(/\\n/g, '\n')
    : privateKeyRaw;
  return { appId, privateKey };
}

function base64Url(input: Buffer | string): string {
  const buffer = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buffer.toString('base64url');
}

/** Build a short-lived RS256 App JWT (`iss` = App ID). */
function mintAppJwt(config: GitHubAppConfig): string {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const payload = {
    iat: nowSeconds - APP_JWT_CLOCK_SKEW_SECONDS,
    exp: nowSeconds + APP_JWT_TTL_SECONDS,
    iss: config.appId,
  };
  const signingInput = `${base64Url(JSON.stringify(header))}.${base64Url(
    JSON.stringify(payload),
  )}`;
  const signature = createSign('RSA-SHA256')
    .update(signingInput)
    .sign(config.privateKey);
  return `${signingInput}.${base64Url(signature)}`;
}

async function githubFetch(
  path: string,
  authorization: string,
  init?: { method?: string; body?: unknown; timeoutMs?: number },
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    init?.timeoutMs ?? GITHUB_REQUEST_TIMEOUT_MS,
  );
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    Authorization: authorization,
    'X-GitHub-Api-Version': GITHUB_API_VERSION,
    'User-Agent': 'canopy-web',
  };
  if (init?.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  try {
    return await fetch(`${GITHUB_API_BASE}${path}`, {
      method: init?.method ?? 'GET',
      headers,
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readString(
  record: Record<string, unknown>,
  key: string,
): string | null {
  const value = record[key];
  return typeof value === 'string' ? value : null;
}

function readNumber(
  record: Record<string, unknown>,
  key: string,
): number | null {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readBoolean(record: Record<string, unknown>, key: string): boolean {
  return record[key] === true;
}

/**
 * Mint (or reuse a cached) installation access token for `installationId`.
 * Throws when the app is unconfigured or GitHub rejects the request.
 */
export async function mintInstallationToken(
  installationId: number,
): Promise<string> {
  return mintCachedInstallationToken(
    installationId,
    installationTokenCache,
    installationId,
    INSTALLATION_TOKEN_PERMISSIONS,
  );
}

async function mintCommentToken(
  installationId: number,
  owner: string,
  repo: string,
): Promise<string> {
  const key = JSON.stringify([
    installationId,
    owner.toLowerCase(),
    repo.toLowerCase(),
  ]);
  return mintCachedInstallationToken(
    installationId,
    commentTokenCache,
    key,
    COMMENT_TOKEN_PERMISSIONS,
    [repo],
  );
}

async function mintCachedInstallationToken<K>(
  installationId: number,
  cache: Map<K, CachedInstallationToken>,
  key: K,
  permissions: InstallationTokenPermissions,
  repositories?: string[],
): Promise<string> {
  const cached = cache.get(key);
  if (cached && cached.refreshAtMs > Date.now()) {
    return cached.token;
  }

  const config = readAppConfig();
  if (!config) {
    throw new Error('GitHub App credentials are not configured');
  }

  const appJwt = mintAppJwt(config);
  const response = await requestInstallationToken(
    installationId,
    appJwt,
    permissions,
    repositories,
  );
  if (!response.ok) {
    // Typed so a suspended or deleted installation (403/404 from the token
    // endpoint) keeps its status all the way to the caller's mapping.
    const error = await githubApiErrorFromResponse(
      'installation token request',
      response,
    );
    throw new GitHubInstallationTokenError(
      error.message,
      error.status,
      error.rateLimited,
    );
  }

  const data: unknown = await response.json();
  if (!isRecord(data)) {
    throw new Error('GitHub installation token response was not an object');
  }
  const token = readString(data, 'token');
  if (!token) {
    throw new Error('GitHub installation token response missing token');
  }
  const expiresAt = readString(data, 'expires_at');
  const expiresAtMs = expiresAt ? Date.parse(expiresAt) : Number.NaN;
  const refreshAtMs = Number.isFinite(expiresAtMs)
    ? expiresAtMs - INSTALLATION_TOKEN_REFRESH_BUFFER_MS
    : Date.now() + INSTALLATION_TOKEN_REFRESH_BUFFER_MS;
  cache.set(key, { token, refreshAtMs });
  return token;
}

/**
 * Fetch authoritative PR data via the installation token. Throws on any
 * non-2xx response so the caller can fall back to client-supplied data.
 */
export async function fetchPullRequest(
  installationId: number,
  owner: string,
  repo: string,
  prNumber: number,
): Promise<GitHubPullRequest> {
  const token = await mintInstallationToken(installationId);
  const response = await githubFetch(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${prNumber}`,
    `token ${token}`,
  );
  if (!response.ok) {
    throw new Error(`GitHub pull request request failed: ${response.status}`);
  }

  const data: unknown = await response.json();
  if (!isRecord(data)) {
    throw new Error('GitHub pull request response was not an object');
  }

  const rawState = readString(data, 'state');
  return {
    state: rawState === 'closed' ? 'closed' : 'open',
    merged: readBoolean(data, 'merged'),
    mergedAt: readString(data, 'merged_at'),
    openedAt: readString(data, 'created_at'),
    additions: readNumber(data, 'additions'),
    deletions: readNumber(data, 'deletions'),
    changedFiles: readNumber(data, 'changed_files'),
    draft: readBoolean(data, 'draft'),
  };
}

/** An issue/PR comment read from GitHub. */
export interface GitHubIssueComment {
  id: number;
  body: string;
  /** Author account type (`Bot` for GitHub Apps, `User` for people, etc.). */
  authorType: string | null;
}

/**
 * Category of a failed GitHub call. `unauthorized` (401), ordinary
 * `forbidden` (403) and `rate-limited` (403 or 429) stay distinct: only a 401
 * can mean the user's authorization is gone. `network` covers transport
 * failures and timeouts (status 0), `invalid-response` a malformed payload,
 * and `incomplete` a listing that could not be proven complete.
 */
export type GitHubApiErrorKind =
  | 'unauthorized'
  | 'forbidden'
  | 'rate-limited'
  | 'not-found'
  | 'server-error'
  | 'network'
  | 'invalid-response'
  | 'too-large'
  | 'incomplete'
  | 'other';

function githubApiErrorKind(
  status: number,
  rateLimited: boolean,
): GitHubApiErrorKind {
  if (rateLimited) return 'rate-limited';
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not-found';
  if (status >= 500) return 'server-error';
  return 'other';
}

/** Error carrying the HTTP status of a failed GitHub API call. */
export class GitHubApiError extends Error {
  readonly status: number;
  /**
   * GitHub signals primary and secondary rate limits with 403 as well as 429;
   * this is derived from response headers or the message so callers can tell a
   * throttled call from a broken installation.
   */
  readonly rateLimited: boolean;
  readonly kind: GitHubApiErrorKind;
  constructor(
    message: string,
    status: number,
    rateLimited = false,
    kind: GitHubApiErrorKind = githubApiErrorKind(status, rateLimited),
  ) {
    super(message);
    this.name = 'GitHubApiError';
    this.status = status;
    this.rateLimited = rateLimited;
    this.kind = kind;
  }
}

/**
 * A rate-limited user-token call (REG-3025), with the earliest time GitHub
 * accepts the user's next request. Always kind `rate-limited`.
 */
export class GitHubRateLimitedError extends GitHubApiError {
  readonly retryAt: Date;
  constructor(message: string, status: number, retryAt: Date) {
    super(message, status, true, 'rate-limited');
    this.name = 'GitHubRateLimitedError';
    this.retryAt = retryAt;
  }
}

/** A failed installation-token request, distinct from a resource failure. */
export class GitHubInstallationTokenError extends GitHubApiError {
  constructor(message: string, status: number, rateLimited = false) {
    super(message, status, rateLimited);
    this.name = 'GitHubInstallationTokenError';
  }
}

export function isGitHubInstallationTokenError(
  error: unknown,
): error is GitHubInstallationTokenError {
  return error instanceof GitHubInstallationTokenError;
}

/**
 * What an HTTP 422 meant. `name-taken` only when GitHub reports a duplicate
 * repository name; every other validation failure is `invalid`. Derived from
 * the response body internally; the body's text is never kept or exposed.
 */
export type GitHubValidationKind = 'name-taken' | 'invalid';

/** An HTTP 422 from a user-token call, with its allowlisted classification. */
export class GitHubValidationError extends GitHubApiError {
  readonly validation: GitHubValidationKind;
  constructor(message: string, validation: GitHubValidationKind) {
    super(message, 422, false);
    this.name = 'GitHubValidationError';
    this.validation = validation;
  }
}

/**
 * Read at most 4096 bytes of an error body, then cancel the stream, so a large
 * or stalled 403 or 422 body can neither be buffered whole nor outlive the
 * request deadline that `githubFetch` cleared once headers arrived.
 */
async function readBoundedErrorBody(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (reader === undefined) {
    return '';
  }
  const limit = 4096;
  const chunks: Uint8Array[] = [];
  let received = 0;
  const deadline = setTimeout(
    () => void reader.cancel(),
    GITHUB_REQUEST_TIMEOUT_MS,
  );
  try {
    while (received < limit) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      chunks.push(value.subarray(0, limit - received));
      received += value.length;
    }
  } catch {
    return '';
  } finally {
    clearTimeout(deadline);
    void reader.cancel().catch((): undefined => undefined);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** Whether a non-2xx GitHub response is a rate limit rather than a refusal. */
async function isRateLimitedResponse(response: Response): Promise<boolean> {
  if (response.status === 429) return true;
  if (response.status !== 403) return false;
  if (
    response.headers.get('x-ratelimit-remaining') === '0' ||
    response.headers.get('retry-after') !== null
  ) {
    return true;
  }
  try {
    const data: unknown = JSON.parse(await readBoundedErrorBody(response));
    const message = isRecord(data) ? readString(data, 'message') : null;
    return (
      message !== null &&
      /secondary rate limit|rate limit exceeded/i.test(message)
    );
  } catch {
    return false;
  }
}

/** Build the typed error for a failed GitHub call, never echoing the body. */
async function githubApiErrorFromResponse(
  what: string,
  response: Response,
): Promise<GitHubApiError> {
  return new GitHubApiError(
    `GitHub ${what} failed: ${response.status}`,
    response.status,
    await isRateLimitedResponse(response),
  );
}

/** Type guard for {@link GitHubApiError} (lets callers branch on `.status`). */
export function isGitHubApiError(error: unknown): error is GitHubApiError {
  return error instanceof GitHubApiError;
}

/** GitHub's max comments page size; used to bound the marker search. */
const ISSUE_COMMENTS_PAGE_SIZE = 100;
/**
 * Page cap for the marker search. 100 comments/page * 10 pages = 1000 comments
 * is far beyond any realistic PR, and bounds the loop so a pathological thread
 * count can't stall the best-effort provenance write.
 */
const ISSUE_COMMENTS_MAX_PAGES = 10;

/**
 * List the issue comments on a PR (PRs are issues for the comments API),
 * following pagination up to a bounded page cap. Requesting only the default
 * first page would miss the idempotency marker on PRs with >30 comments and
 * cause a duplicate comment to be posted. Throws on any non-2xx response so the
 * caller can treat it as a no-op.
 */
export async function listIssueComments(
  installationId: number,
  owner: string,
  repo: string,
  prNumber: number,
): Promise<GitHubIssueComment[]> {
  const token = await mintInstallationToken(installationId);
  const comments: GitHubIssueComment[] = [];
  for (let page = 1; page <= ISSUE_COMMENTS_MAX_PAGES; page += 1) {
    const response = await githubFetch(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${prNumber}/comments?per_page=${ISSUE_COMMENTS_PAGE_SIZE}&page=${page}`,
      `token ${token}`,
    );
    if (!response.ok) {
      throw new Error(`GitHub list issue comments failed: ${response.status}`);
    }
    const data: unknown = await response.json();
    if (!Array.isArray(data)) {
      throw new Error('GitHub issue comments response was not an array');
    }
    for (const entry of data) {
      if (!isRecord(entry)) {
        continue;
      }
      const id = readNumber(entry, 'id');
      if (id === null) {
        continue;
      }
      const userRecord = entry['user'];
      const authorType = isRecord(userRecord)
        ? readString(userRecord, 'type')
        : null;
      comments.push({
        id,
        body: readString(entry, 'body') ?? '',
        authorType,
      });
    }
    // A short page means we've reached the end; stop before the cap.
    if (data.length < ISSUE_COMMENTS_PAGE_SIZE) {
      break;
    }
  }
  return comments;
}

/**
 * Post a new issue comment on a PR. Throws on any non-2xx response. Returns the
 * created comment so the caller can persist its id for future PATCHes.
 */
export async function postIssueComment(
  installationId: number,
  owner: string,
  repo: string,
  prNumber: number,
  body: string,
): Promise<GitHubIssueComment> {
  const token = await mintCommentToken(installationId, owner, repo);
  const response = await githubFetch(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${prNumber}/comments`,
    `token ${token}`,
    { method: 'POST', body: { body } },
  );
  if (!response.ok) {
    throw new Error(`GitHub post issue comment failed: ${response.status}`);
  }
  const data: unknown = await response.json();
  if (!isRecord(data)) {
    throw new Error('GitHub post issue comment response was not an object');
  }
  const id = readNumber(data, 'id');
  if (id === null) {
    throw new Error('GitHub post issue comment response missing id');
  }
  const userRecord = data['user'];
  const authorType = isRecord(userRecord)
    ? readString(userRecord, 'type')
    : null;
  return { id, body: readString(data, 'body') ?? '', authorType };
}

/**
 * Fetch a single issue comment by id.
 *
 * Exists so a caller can cheaply check whether a comment it already posted
 * still exists (and still says what it wrote) WITHOUT issuing a PATCH. A PATCH
 * used purely as a liveness probe records a content edit on GitHub every time,
 * so a periodic revalidation would grow an "edited N times" history on every
 * comment forever. A GET has no such side effect.
 *
 * Throws a typed {@link GitHubApiError} on any non-2xx so callers can branch on
 * a 404 (comment deleted on GitHub) exactly as they do for `patchIssueComment`.
 */
export async function getIssueComment(
  installationId: number,
  owner: string,
  repo: string,
  commentId: number | bigint,
): Promise<GitHubIssueComment> {
  const token = await mintInstallationToken(installationId);
  const response = await githubFetch(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/comments/${commentId}`,
    `token ${token}`,
  );
  if (!response.ok) {
    throw await githubApiErrorFromResponse('get issue comment', response);
  }
  const data: unknown = await response.json();
  if (!isRecord(data)) {
    throw new Error('GitHub get issue comment response was not an object');
  }
  const id = readNumber(data, 'id');
  if (id === null) {
    throw new Error('GitHub get issue comment response missing id');
  }
  const userRecord = data['user'];
  const authorType = isRecord(userRecord)
    ? readString(userRecord, 'type')
    : null;
  return { id, body: readString(data, 'body') ?? '', authorType };
}

/**
 * Edit an existing issue comment by id. Throws on any non-2xx response.
 */
export async function patchIssueComment(
  installationId: number,
  owner: string,
  repo: string,
  commentId: number | bigint,
  body: string,
): Promise<void> {
  const token = await mintCommentToken(installationId, owner, repo);
  const response = await githubFetch(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/comments/${commentId}`,
    `token ${token}`,
    { method: 'PATCH', body: { body } },
  );
  if (!response.ok) {
    // Typed so callers can detect a 404 (comment deleted on GitHub) and
    // self-heal by re-creating rather than PATCH-404ing forever.
    throw await githubApiErrorFromResponse('patch issue comment', response);
  }
}

export interface GitHubAppInstallation {
  id: number;
  accountId: number | null;
  accountType: 'User' | 'Organization' | null;
  accountLogin: string | null;
  suspended: boolean;
}

/** Verify an installation belongs to this App using its App JWT. */
export async function getAppInstallation(
  installationId: number,
): Promise<GitHubAppInstallation | null> {
  const config = readAppConfig();
  if (config === null) {
    throw new Error('GitHub App credentials are not configured');
  }
  const response = await githubFetch(
    `/app/installations/${installationId}`,
    `Bearer ${mintAppJwt(config)}`,
  );
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw await githubApiErrorFromResponse(
      'app installation request',
      response,
    );
  }
  const data: unknown = await response.json();
  if (!isRecord(data) || typeof data.id !== 'number') {
    throw new Error('GitHub app installation response is invalid');
  }
  return {
    id: data.id,
    accountId: isRecord(data.account) ? readNumber(data.account, 'id') : null,
    accountType:
      isRecord(data.account) &&
      (data.account.type === 'User' || data.account.type === 'Organization')
        ? data.account.type
        : null,
    accountLogin: isRecord(data.account)
      ? readString(data.account, 'login')
      : null,
    suspended:
      typeof data.suspended_at === 'string' && data.suspended_at.length > 0,
  };
}

/** Read the completing user's GitHub account identity. */
export async function getAuthenticatedGitHubUserId(
  userAccessToken: string,
): Promise<number> {
  const response = await githubFetch('/user', `Bearer ${userAccessToken}`);
  if (!response.ok) {
    throw await githubApiErrorFromResponse('user request', response);
  }
  const data: unknown = await response.json();
  const id = isRecord(data) ? readNumber(data, 'id') : null;
  if (id === null) {
    throw new GitHubApiError(
      `GitHub user response is invalid: ${response.status}`,
      response.status,
    );
  }
  return id;
}

/** Read an active organization membership using the completing user's token. */
export async function getUserOrganizationRole(
  userAccessToken: string,
  orgLogin: string,
): Promise<'admin' | 'member' | null> {
  const response = await githubFetch(
    `/user/memberships/orgs/${encodeURIComponent(orgLogin)}`,
    `Bearer ${userAccessToken}`,
  );
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    // A 403 can indicate missing permissions or a rate limit.
    throw await githubApiErrorFromResponse(
      'organization membership request',
      response,
    );
  }
  const data: unknown = await response.json();
  return isRecord(data) &&
    data.state === 'active' &&
    (data.role === 'admin' || data.role === 'member')
    ? data.role
    : null;
}

/**
 * Parse `https://github.com/{owner}/{repo}/pull/{n}` into its components.
 * Returns null for malformed or non-github.com URLs (caller falls back).
 */
export function parsePrUrl(prUrl: string): ParsedPrUrl | null {
  let url: URL;
  try {
    url = new URL(prUrl);
  } catch {
    return null;
  }
  if (url.hostname !== 'github.com' && url.hostname !== 'www.github.com') {
    return null;
  }
  const segments = url.pathname.split('/').filter((part) => part.length > 0);
  // Expect: {owner}/{repo}/pull/{n}
  if (segments.length < 4 || segments[2] !== 'pull') {
    return null;
  }
  const [owner, repo] = segments;
  const prNumber = Number.parseInt(segments[3], 10);
  if (!owner || !repo || !Number.isInteger(prNumber) || prNumber <= 0) {
    return null;
  }
  return { owner, repo, prNumber };
}

/** One repository the GitHub App installation can see (CAN-2945). */
export interface GitHubInstallationRepository {
  /** Immutable GitHub repository id; the identity Canopy stores. */
  id: number;
  fullName: string;
  owner: string;
  name: string;
  defaultBranch: string;
  private: boolean;
  archived: boolean;
  htmlUrl: string;
  /**
   * Display metadata (CAN-3489), present only when GitHub's payload carries
   * the field: `null` when it is empty or malformed. Seeding copies it onto
   * the organization's project repositories for the desktop catalog.
   */
  description?: string | null;
  visibility?: GitHubRepositoryVisibility;
  /** Last push (or, before any push, last update) as ISO 8601. */
  updatedAt?: string | null;
}

export type GitHubRepositoryVisibility = 'PUBLIC' | 'PRIVATE' | 'INTERNAL';

export interface GitHubInstallationRepositoryPage {
  repositories: GitHubInstallationRepository[];
  repositorySelection: 'all' | 'selected' | null;
  /** Next `page` number from the `Link` header, or `null` on the last page. */
  nextPage: number | null;
  /**
   * GitHub's `total_count` of repositories the installation can access, or
   * `null` when the response has none. The scheduled seeding refresh
   * (CAN-3413) compares it with what it listed and hides nothing unless they
   * agree. Optional so test loaders may omit it; an omitted count is unknown.
   */
  totalCount?: number | null;
}

function readVisibility(
  value: Record<string, unknown>,
): GitHubRepositoryVisibility | undefined {
  switch (value.visibility) {
    case 'public':
      return 'PUBLIC';
    case 'private':
      return 'PRIVATE';
    case 'internal':
      return 'INTERNAL';
    default:
      return undefined;
  }
}

function readTimestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/**
 * The display metadata GitHub's repository payload carries. A field the
 * payload omits stays absent, so callers can tell "not read" from "empty".
 */
function readRepositoryMetadata(
  value: Record<string, unknown>,
): Pick<
  GitHubInstallationRepository,
  'description' | 'visibility' | 'updatedAt'
> {
  const visibility = readVisibility(value);
  const hasTimes = 'pushed_at' in value || 'updated_at' in value;
  return {
    ...('description' in value
      ? {
          description:
            typeof value.description === 'string' && value.description !== ''
              ? value.description
              : null,
        }
      : {}),
    ...(visibility ? { visibility } : {}),
    ...(hasTimes
      ? {
          updatedAt:
            readTimestamp(value.pushed_at) ?? readTimestamp(value.updated_at),
        }
      : {}),
  };
}

/** GitHub's maximum page size for the installation repositories list. */
export const GITHUB_INSTALLATION_REPOSITORIES_MAX_PER_PAGE = 100;

function readRepository(value: unknown): GitHubInstallationRepository | null {
  if (!isRecord(value)) {
    return null;
  }
  const id = readNumber(value, 'id');
  const fullName = readString(value, 'full_name');
  const name = readString(value, 'name');
  const owner = isRecord(value.owner) ? readString(value.owner, 'login') : null;
  const defaultBranch = readString(value, 'default_branch');
  const htmlUrl = readString(value, 'html_url');
  if (
    id === null ||
    !Number.isInteger(id) ||
    id <= 0 ||
    !fullName ||
    !name ||
    !owner ||
    !defaultBranch ||
    !htmlUrl
  ) {
    return null;
  }
  return {
    id,
    fullName,
    owner,
    name,
    defaultBranch,
    private: readBoolean(value, 'private'),
    archived: readBoolean(value, 'archived'),
    htmlUrl,
    ...readRepositoryMetadata(value),
  };
}

/** Page number of the `rel="next"` link, or `null` when there is none. */
function readNextPage(linkHeader: string | null): number | null {
  if (!linkHeader) {
    return null;
  }
  for (const part of linkHeader.split(',')) {
    const match = /<([^>]+)>;\s*rel="next"/.exec(part.trim());
    if (!match) {
      continue;
    }
    try {
      const page = new URL(match[1]).searchParams.get('page');
      const parsed = page === null ? Number.NaN : Number.parseInt(page, 10);
      return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * List the repositories the installation can see, one page at a time. The
 * optional `query` is a case-insensitive substring filter on the full name,
 * applied to the fetched page only: the endpoint has no server-side search.
 * Throws {@link GitHubApiError} on any non-2xx response; the message never
 * carries the installation token.
 */
export async function listInstallationRepositories(
  installationId: number,
  options: { page?: number; perPage?: number; query?: string } = {},
): Promise<GitHubInstallationRepositoryPage> {
  const page =
    options.page !== undefined &&
    Number.isInteger(options.page) &&
    options.page > 0
      ? options.page
      : 1;
  const perPage = Math.min(
    GITHUB_INSTALLATION_REPOSITORIES_MAX_PER_PAGE,
    options.perPage !== undefined &&
      Number.isInteger(options.perPage) &&
      options.perPage > 0
      ? options.perPage
      : GITHUB_INSTALLATION_REPOSITORIES_MAX_PER_PAGE,
  );
  const token = await mintInstallationToken(installationId);
  const response = await githubFetch(
    `/installation/repositories?per_page=${perPage}&page=${page}`,
    `token ${token}`,
  );
  if (!response.ok) {
    throw await githubApiErrorFromResponse(
      'installation repositories request',
      response,
    );
  }
  const data: unknown = await response.json();
  const rows: unknown[] =
    isRecord(data) && Array.isArray(data.repositories) ? data.repositories : [];
  const needle = options.query?.trim().toLowerCase() ?? '';
  const repositories: GitHubInstallationRepository[] = [];
  for (const row of rows) {
    const repository = readRepository(row);
    if (
      repository &&
      (needle === '' || repository.fullName.toLowerCase().includes(needle))
    ) {
      repositories.push(repository);
    }
  }
  // `repository_selection` is a documented top-level field of THIS list
  // response (schema: `total_count`, `repositories`, `repository_selection`),
  // not only of the installation resource; see
  // https://docs.github.com/en/rest/apps/installations#list-repositories-accessible-to-the-app-installation
  // Anything other than the two documented literals normalizes to `null`.
  const repositorySelection = isRecord(data)
    ? readString(data, 'repository_selection')
    : null;
  const totalCount = isRecord(data) ? readNumber(data, 'total_count') : null;
  return {
    repositories,
    nextPage: readNextPage(response.headers.get('Link')),
    repositorySelection:
      repositorySelection === 'all' || repositorySelection === 'selected'
        ? repositorySelection
        : null,
    totalCount:
      totalCount !== null && Number.isInteger(totalCount) && totalCount >= 0
        ? totalCount
        : null,
  };
}

/**
 * A repository an installation lookup confirmed, with its owner's immutable
 * account id (decimal), or `null` when GitHub's payload omits it.
 */
export interface GitHubVerifiedInstallationRepository extends GitHubInstallationRepository {
  ownerId: string | null;
}

function readRepositoryOwnerId(value: unknown): string | null {
  if (!isRecord(value) || !isRecord(value.owner)) return null;
  const id = readNumber(value.owner, 'id');
  return id !== null && Number.isSafeInteger(id) && id > 0 ? String(id) : null;
}

/**
 * Read one repository by its immutable id through the installation, so a
 * client-supplied `providerRepoId` can be revalidated against the org's own
 * installation. Returns the repository only after an App-authenticated lookup
 * confirms installation membership; returns `null` on either lookup
 * returning 404 or an installation id mismatch. Unexpected repository payloads
 * and other non-2xx responses throw a GitHubApiError without exposing tokens.
 */
export async function getInstallationRepository(
  installationId: number,
  providerRepoId: number,
): Promise<GitHubVerifiedInstallationRepository | null> {
  const token = await mintInstallationToken(installationId);
  const response = await githubFetch(
    `/repositories/${providerRepoId}`,
    `token ${token}`,
  );
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw await githubApiErrorFromResponse('repository request', response);
  }
  const data: unknown = await response.json();
  const repository = readRepository(data);
  if (repository === null) {
    throw new GitHubApiError(
      'GitHub repository response had an unexpected shape',
      response.status,
    );
  }
  const config = readAppConfig();
  if (config === null) {
    throw new Error('GitHub App credentials are not configured');
  }
  const installationResponse = await githubFetch(
    `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}/installation`,
    `Bearer ${mintAppJwt(config)}`,
  );
  if (installationResponse.status === 404) {
    return null;
  }
  if (installationResponse.ok === false) {
    throw await githubApiErrorFromResponse(
      'repository installation request',
      installationResponse,
    );
  }
  const installationData: unknown = await installationResponse.json();
  return installationResponse.status === 200 &&
    isRecord(installationData) &&
    readNumber(installationData, 'id') === installationId
    ? { ...repository, ownerId: readRepositoryOwnerId(data) }
    : null;
}

/**
 * Read one repository by owner/name and confirm that the requested App
 * installation owns it. This is used when a member supplies Git coordinates
 * but does not know GitHub's immutable repository id.
 */
export async function getInstallationRepositoryByName(
  installationId: number,
  owner: string,
  name: string,
): Promise<GitHubVerifiedInstallationRepository | null> {
  const token = await mintInstallationToken(installationId);
  const repositoryPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  const response = await githubFetch(repositoryPath, `token ${token}`);
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw await githubApiErrorFromResponse('repository request', response);
  }
  const data: unknown = await response.json();
  const repository = readRepository(data);
  if (repository === null) {
    throw new GitHubApiError(
      'GitHub repository response had an unexpected shape',
      response.status,
    );
  }
  const config = readAppConfig();
  if (config === null) {
    throw new Error('GitHub App credentials are not configured');
  }
  const installationResponse = await githubFetch(
    `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}/installation`,
    `Bearer ${mintAppJwt(config)}`,
  );
  if (installationResponse.status === 404) {
    return null;
  }
  if (!installationResponse.ok) {
    throw await githubApiErrorFromResponse(
      'repository installation request',
      installationResponse,
    );
  }
  const installationData: unknown = await installationResponse.json();
  return installationResponse.status === 200 &&
    isRecord(installationData) &&
    readNumber(installationData, 'id') === installationId
    ? { ...repository, ownerId: readRepositoryOwnerId(data) }
    : null;
}

// ---------------------------------------------------------------------------
// User-token reads (REG-3020): the authenticated GitHub identity, the COMPLETE
// list of this App's installations the user can see, and the user's own
// permission on one repository. Connect GitHub for cloud treats these as
// evidence, so a read either returns a validated, complete answer or throws a
// typed GitHubApiError; it never returns a partial list.
// ---------------------------------------------------------------------------

/** One installation of this App visible to the authenticated user. */
export interface GitHubUserInstallation {
  id: string;
  /** Installation owner (user or organization), not the connecting user. */
  accountId: string;
  accountLogin: string;
  accountType: 'User' | 'Organization';
  repositorySelection: 'all' | 'selected';
  suspended: boolean;
  /** The installation grants {@link GITHUB_APP_PERMISSION_CONTRACT}. */
  permissionsApproved: boolean;
  /**
   * The installation grants an accepted repository-creation permission. It is
   * evaluated separately from `permissionsApproved`: creating repositories
   * never raises the Connect minimum. The raw permissions map is not kept.
   */
  repositoryCreationPermission: boolean;
}

/**
 * The documented minimum App permission set an installation must grant
 * before Connect GitHub for cloud uses it. Extra permissions never invalidate
 * an installation; Workflows is not required. Bump `version` whenever
 * `minimum` changes so stored approvals can be re-evaluated.
 */
export const GITHUB_APP_PERMISSION_CONTRACT = {
  version: 1,
  minimum: {
    contents: ['write'],
    pull_requests: ['write'],
    checks: ['read', 'write'],
    actions: ['read', 'write'],
    statuses: ['read', 'write'],
    metadata: ['read', 'write'],
  },
} as const;

/** GitHub's maximum page size for `GET /user/installations`. */
export const GITHUB_USER_INSTALLATIONS_PAGE_SIZE = 100;
/** Safety budget; more pages than this fails instead of truncating. */
export const GITHUB_USER_INSTALLATIONS_MAX_PAGES = 100;

const USER_INSTALLATIONS_REQUEST = 'user installations request';

/**
 * A GitHub id as a canonical positive decimal string, or null. JSON numbers
 * are accepted only when they are safe integers; zero, negative, fractional
 * and unsafe values are rejected. Strings keep ids beyond 2^53 exact, within
 * the signed 64-bit range (the browser-safe `isCanonicalGitHubId`).
 */
export function parseGitHubId(value: unknown): string | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  }
  return isCanonicalGitHubId(value) ? value : null;
}

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  '127.0.0.1',
  'localhost',
  '[::1]',
]);

/**
 * Base URL for user-token reads. The E2E seam applies only outside
 * production, under the harness marker, and only to a bare loopback http(s)
 * origin with no credentials, path, query or fragment; any other value falls
 * back to the real API. App-JWT and installation-token calls never use it.
 */
export function githubUserApiBase(): string {
  if (
    process.env.NODE_ENV === 'production' ||
    process.env.CANOPY_PORTAL_E2E !== '1'
  ) {
    return GITHUB_API_BASE;
  }
  // Test-only REST seam for the cloud E2E harness's GitHub user stub, read
  // statically after the guard so a production build strips the name.
  const raw = process.env.CANOPY_PORTAL_E2E_GITHUB_API_BASE_URL?.trim();
  if (!raw || raw.includes('?') || raw.includes('#')) return GITHUB_API_BASE;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return GITHUB_API_BASE;
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    !LOOPBACK_HOSTS.has(url.hostname) ||
    url.username !== '' ||
    url.password !== '' ||
    url.pathname !== '/'
  ) {
    return GITHUB_API_BASE;
  }
  return url.origin;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([
  301, 302, 303, 307, 308,
]);
const GITHUB_USER_MAX_REDIRECTS = 2;

interface GitHubUserResponse {
  status: number;
  headers: Headers;
  body: unknown;
}

function invalidGitHubResponse(what: string, status: number): GitHubApiError {
  return new GitHubApiError(
    `GitHub ${what} response is invalid`,
    status,
    false,
    'invalid-response',
  );
}

function sameOriginRedirect(response: Response, current: URL): URL | null {
  const location = response.headers.get('location');
  if (!location) return null;
  try {
    const next = new URL(location, current);
    return next.origin === current.origin ? next : null;
  } catch {
    return null;
  }
}

type GitHubUserMethod = 'GET' | 'POST' | 'DELETE';

/** A response body larger than the caller's byte budget. */
class ResponseBodyTooLargeError extends Error {}

/**
 * Read a JSON body. With a byte budget, a larger declared Content-Length is
 * refused unread and the stream is cancelled at the limit, so an oversized or
 * endless body is never buffered whole.
 */
async function readJsonBody(
  response: Response,
  maxBytes: number | undefined,
): Promise<unknown> {
  if (maxBytes === undefined) return response.json();
  const ignore = (): undefined => undefined;
  const declared = response.headers.get('content-length');
  if (
    declared !== null &&
    /^[0-9]+$/.test(declared) &&
    Number(declared) > maxBytes
  ) {
    await response.body?.cancel().catch(ignore);
    throw new ResponseBodyTooLargeError();
  }
  const reader = response.body?.getReader();
  if (reader === undefined) throw new SyntaxError('empty response body');
  const chunks: Uint8Array[] = [];
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.length;
      if (received > maxBytes) throw new ResponseBodyTooLargeError();
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(ignore);
  }
  const parsed: unknown = JSON.parse(
    new TextDecoder().decode(Buffer.concat(chunks)),
  );
  return parsed;
}

/** Whether a 422 body reports a duplicate repository name. */
function isDuplicateNameValidation(data: unknown): boolean {
  if (!isObjectRecord(data) || !Array.isArray(data.errors)) return false;
  const errors: readonly unknown[] = data.errors;
  return errors.some(
    (entry) =>
      isObjectRecord(entry) &&
      entry.resource === 'Repository' &&
      entry.field === 'name' &&
      (entry.code === 'already_exists' ||
        (entry.code === 'custom' &&
          typeof entry.message === 'string' &&
          /name already exists/i.test(entry.message))),
  );
}

async function readValidationKind(
  response: Response,
): Promise<GitHubValidationKind> {
  try {
    const data: unknown = JSON.parse(await readBoundedErrorBody(response));
    return isDuplicateNameValidation(data) ? 'name-taken' : 'invalid';
  } catch {
    return 'invalid';
  }
}

/** Typed error for a failed user-token call; a 422 also carries its kind. */
async function githubUserErrorFromResponse(
  what: string,
  response: Response,
): Promise<GitHubApiError> {
  if (response.status !== 422) {
    return githubApiErrorFromResponse(what, response);
  }
  return new GitHubValidationError(
    `GitHub ${what} failed: 422`,
    await readValidationKind(response),
  );
}

/**
 * A request with a user token. One deadline covers redirects and reading the
 * JSON body: `timeoutMs`, else the shared {@link GITHUB_REQUEST_TIMEOUT_MS}.
 * GET follows a bounded number of redirects, only within the same origin, so
 * the token is never sent elsewhere. Any other method uses manual redirects
 * and is never followed or retried: a 3xx surfaces as an error, so a POST or
 * DELETE is sent at most once. `maxBodyBytes` bounds the buffered success
 * body (`too-large` beyond it); a 204 has none (`body: null`). Errors never
 * carry the token or the response body.
 */
async function githubUserRequest(
  method: GitHubUserMethod,
  path: string,
  token: string,
  what: string,
  options: {
    readonly body?: unknown;
    readonly maxBodyBytes?: number;
    readonly timeoutMs?: number;
  } = {},
): Promise<GitHubUserResponse> {
  const { body, maxBodyBytes } = options;
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? GITHUB_REQUEST_TIMEOUT_MS,
  );
  const networkError = (): GitHubApiError =>
    new GitHubApiError(`GitHub ${what} failed: network`, 0, false, 'network');
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': GITHUB_API_VERSION,
    'User-Agent': 'canopy-web',
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const payload = body === undefined ? undefined : JSON.stringify(body);
  try {
    let url = new URL(path, githubUserApiBase());
    for (let redirects = 0; ; redirects += 1) {
      let response: Response;
      try {
        response = await fetch(url, {
          method,
          headers,
          body: payload,
          redirect: 'manual',
          signal: controller.signal,
        });
      } catch {
        throw networkError();
      }
      if (REDIRECT_STATUSES.has(response.status)) {
        void response.body?.cancel().catch((): undefined => undefined);
        const next =
          method === 'GET' && redirects < GITHUB_USER_MAX_REDIRECTS
            ? sameOriginRedirect(response, url)
            : null;
        if (next === null) {
          throw new GitHubApiError(
            `GitHub ${what} failed: ${response.status}`,
            response.status,
            false,
            'other',
          );
        }
        url = next;
        continue;
      }
      if (!response.ok) {
        throw await githubUserErrorFromResponse(what, response);
      }
      return await readUserSuccess(response, what, {
        maxBodyBytes,
        aborted: () => controller.signal.aborted,
        networkError,
      });
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A successful user-token response: its JSON body (bounded by
 * `maxBodyBytes`), or `null` for a 204, which has none.
 */
async function readUserSuccess(
  response: Response,
  what: string,
  options: {
    readonly maxBodyBytes: number | undefined;
    readonly aborted: () => boolean;
    readonly networkError: () => GitHubApiError;
  },
): Promise<GitHubUserResponse> {
  if (response.status === 204) {
    void response.body?.cancel().catch((): undefined => undefined);
    return { status: response.status, headers: response.headers, body: null };
  }
  let parsed: unknown;
  try {
    parsed = await readJsonBody(response, options.maxBodyBytes);
  } catch (error) {
    if (error instanceof ResponseBodyTooLargeError) {
      throw new GitHubApiError(
        `GitHub ${what} response is too large`,
        response.status,
        false,
        'too-large',
      );
    }
    throw options.aborted()
      ? options.networkError()
      : invalidGitHubResponse(what, response.status);
  }
  return { status: response.status, headers: response.headers, body: parsed };
}

/** GET with a user token; see {@link githubUserRequest}. */
function githubUserGet(
  path: string,
  token: string,
  what: string,
): Promise<GitHubUserResponse> {
  return githubUserRequest('GET', path, token, what);
}

/** The authenticated user's GitHub identity (`GET /user`). */
export async function getAuthenticatedGitHubUser(
  token: string,
): Promise<{ id: string; login: string }> {
  const response = await githubUserGet('/user', token, 'user request');
  const body = response.body;
  const id = isObjectRecord(body) ? parseGitHubId(body.id) : null;
  const login = isObjectRecord(body) ? body.login : null;
  if (id === null || typeof login !== 'string' || login.trim() === '') {
    throw invalidGitHubResponse('user request', response.status);
  }
  return { id, login };
}

function configuredGitHubAppId(): string | null {
  return parseGitHubId(process.env.GITHUB_APP_ID?.trim());
}

function grantsPermissionContract(
  permissions: Record<string, unknown>,
): boolean {
  return Object.entries(GITHUB_APP_PERMISSION_CONTRACT.minimum).every(
    ([name, levels]) => {
      const level = permissions[name];
      return (
        typeof level === 'string' && levels.some((allowed) => allowed === level)
      );
    },
  );
}

/**
 * Installation permissions that allow creating repositories. Administration
 * write is the key GitHub's REST schema defines for an installation's
 * `permissions` object at API version 2022-11-28. GitHub's documentation also
 * names a "Repository creation" permission, but the schema does not define a
 * key for it, so no installation grant is accepted under that name.
 */
const REPOSITORY_CREATION_PERMISSION_GRANTS: readonly {
  readonly name: string;
  readonly level: string;
}[] = [{ name: 'administration', level: 'write' }];

function grantsRepositoryCreation(
  permissions: Record<string, unknown>,
): boolean {
  return REPOSITORY_CREATION_PERMISSION_GRANTS.some(
    ({ name, level }) => permissions[name] === level,
  );
}

const WELL_FORMED_OWNER_TYPE = /^[A-Za-z][A-Za-z_-]{0,63}$/;

type UserInstallationRow =
  | { kind: 'installation'; installation: GitHubUserInstallation }
  | { kind: 'other-app' }
  | { kind: 'unsupported-owner'; id: string };

function installationOwnerType(row: Record<string, unknown>): string | null {
  const accountType = isObjectRecord(row.account)
    ? row.account.type
    : undefined;
  const ownerType =
    accountType === undefined || accountType === null
      ? row.target_type
      : accountType;
  return typeof ownerType === 'string' ? ownerType : null;
}

/** One `/user/installations` row, or null when it is malformed. */
function readUserInstallationRow(
  value: unknown,
  appId: string | null,
): UserInstallationRow | null {
  if (!isObjectRecord(value)) return null;
  const rowAppId = readRowAppId(value.app_id, appId);
  if (rowAppId === 'malformed') return null;
  if (rowAppId === 'other') return { kind: 'other-app' };
  const id = parseGitHubId(value.id);
  const ownerType = installationOwnerType(value);
  if (id === null || ownerType === null) return null;
  if (ownerType !== 'User' && ownerType !== 'Organization') {
    return WELL_FORMED_OWNER_TYPE.test(ownerType)
      ? { kind: 'unsupported-owner', id }
      : null;
  }
  const owner = readInstallationOwner(value.account);
  const repositorySelection = value.repository_selection;
  const permissions = value.permissions;
  const suspended = readSuspended(value.suspended_at);
  if (
    owner === null ||
    (repositorySelection !== 'all' && repositorySelection !== 'selected') ||
    !isObjectRecord(permissions) ||
    suspended === null
  ) {
    return null;
  }
  return {
    kind: 'installation',
    installation: {
      id,
      ...owner,
      accountType: ownerType,
      repositorySelection,
      suspended,
      permissionsApproved: grantsPermissionContract(permissions),
      repositoryCreationPermission: grantsRepositoryCreation(permissions),
    },
  };
}

/**
 * Whether a row's `app_id` is this App's. Only an explicit, well-formed id of
 * another App marks a row as foreign; without a configured App id every row
 * is treated as this App's and validated.
 */
function readRowAppId(
  value: unknown,
  appId: string | null,
): 'this' | 'other' | 'malformed' {
  if (appId === null || value === undefined || value === null) return 'this';
  const rowAppId = parseGitHubId(value);
  if (rowAppId === null) return 'malformed';
  return rowAppId === appId ? 'this' : 'other';
}

function readInstallationOwner(
  value: unknown,
): { accountId: string; accountLogin: string } | null {
  if (!isObjectRecord(value)) return null;
  const accountId = parseGitHubId(value.id);
  const accountLogin = value.login;
  if (
    accountId === null ||
    typeof accountLogin !== 'string' ||
    accountLogin.trim() === ''
  ) {
    return null;
  }
  return { accountId, accountLogin };
}

/** `suspended_at` is null or a timestamp; anything else is malformed. */
function readSuspended(value: unknown): boolean | null {
  if (value === undefined || value === null) return false;
  return typeof value === 'string' && value !== '' ? true : null;
}

function readUserInstallationsPage(
  body: unknown,
): { totalCount: number; rows: readonly unknown[] } | null {
  if (!isObjectRecord(body)) return null;
  const totalCount = body.total_count;
  if (
    typeof totalCount !== 'number' ||
    !Number.isSafeInteger(totalCount) ||
    totalCount < 0
  ) {
    return null;
  }
  const installations = body.installations;
  if (!Array.isArray(installations)) return null;
  const rows: readonly unknown[] = installations;
  return { totalCount, rows };
}

/**
 * The page number of the `rel="next"` link, or null when there is none. Only
 * the page number is used: requests are always rebuilt against the fixed API
 * base. A `rel="next"` entry that cannot be read, or that names another
 * resource than `pathname`, throws, because treating it as the last page would
 * truncate the listing.
 */
function readUserNextPage(
  linkHeader: string | null,
  status: number,
  what: string,
  pathname: string,
): number | null {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(',')) {
    const rel = /;\s*rel="([^"]*)"/.exec(part)?.[1] ?? '';
    if (!rel.split(/\s+/).includes('next')) continue;
    const target = /^\s*<([^>]*)>/.exec(part)?.[1];
    let url: URL;
    try {
      url = new URL(target ?? '');
    } catch {
      throw invalidGitHubResponse(what, status);
    }
    const page = url.searchParams.get('page');
    if (
      url.pathname !== pathname ||
      page === null ||
      !/^[1-9][0-9]{0,5}$/.test(page)
    ) {
      throw invalidGitHubResponse(what, status);
    }
    return Number(page);
  }
  return null;
}

function incompleteInstallations(status: number): GitHubApiError {
  return new GitHubApiError(
    'GitHub user installations listing is incomplete',
    status,
    false,
    'incomplete',
  );
}

/** Rows accumulated across pages, with the checks that prove completeness. */
class UserInstallationsSnapshot {
  private readonly installations: GitHubUserInstallation[] = [];
  private readonly seenIds = new Set<string>();
  private rowsSeen = 0;
  private totalCount: number | null = null;

  constructor(private readonly appId: string | null) {}

  addPage(body: unknown, status: number): void {
    const parsed = readUserInstallationsPage(body);
    if (parsed === null) {
      throw invalidGitHubResponse(USER_INSTALLATIONS_REQUEST, status);
    }
    // A total that changes between pages means the listing moved under us.
    if (this.totalCount !== null && parsed.totalCount !== this.totalCount) {
      throw incompleteInstallations(status);
    }
    this.totalCount = parsed.totalCount;
    this.rowsSeen += parsed.rows.length;
    for (const value of parsed.rows) this.addRow(value, status);
  }

  /** The installations, once every listed row has been read exactly once. */
  complete(status: number): GitHubUserInstallation[] {
    if (this.rowsSeen !== this.totalCount) {
      throw incompleteInstallations(status);
    }
    return this.installations;
  }

  private addRow(value: unknown, status: number): void {
    const row = readUserInstallationRow(value, this.appId);
    if (row === null) {
      throw invalidGitHubResponse(USER_INSTALLATIONS_REQUEST, status);
    }
    if (row.kind === 'other-app') return;
    const id = row.kind === 'installation' ? row.installation.id : row.id;
    if (this.seenIds.has(id)) throw incompleteInstallations(status);
    this.seenIds.add(id);
    if (row.kind === 'unsupported-owner') {
      loggerFor('github-app-client').warn('GitHub installation skipped', {
        code: 'GITHUB_INSTALLATION_OWNER_TYPE_UNSUPPORTED',
        installationId: id,
      });
      return;
    }
    this.installations.push(row.installation);
  }
}

/**
 * Every installation of this App the user can see (`GET /user/installations`),
 * read page by page via `Link: rel="next"` until the last page. Throws a
 * GitHubApiError (never a truncated list) on any failed page, malformed
 * response or row of this App, inconsistent pagination, or when the page
 * budget runs out first. Rows that explicitly belong to another App are
 * ignored; owners of a well-formed but unsupported type are skipped with a
 * fixed diagnostic.
 */
export async function listUserInstallations(
  token: string,
): Promise<GitHubUserInstallation[]> {
  const snapshot = new UserInstallationsSnapshot(configuredGitHubAppId());
  for (let page = 1; page <= GITHUB_USER_INSTALLATIONS_MAX_PAGES; page += 1) {
    const response = await githubUserGet(
      `/user/installations?per_page=${GITHUB_USER_INSTALLATIONS_PAGE_SIZE}&page=${page}`,
      token,
      USER_INSTALLATIONS_REQUEST,
    );
    snapshot.addPage(response.body, response.status);
    const nextPage = readUserNextPage(
      response.headers.get('link'),
      response.status,
      USER_INSTALLATIONS_REQUEST,
      '/user/installations',
    );
    if (nextPage === null) return snapshot.complete(response.status);
    if (nextPage !== page + 1) {
      throw invalidGitHubResponse(USER_INSTALLATIONS_REQUEST, response.status);
    }
  }
  throw incompleteInstallations(200);
}

const GITHUB_NAME_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;

function isGitHubName(value: string): boolean {
  return GITHUB_NAME_PATTERN.test(value) && value !== '.' && value !== '..';
}

/**
 * The authenticated user's own permission on one repository. Only
 * `permissions.push === true` yields `write`; `pull === true` yields `read`.
 * Missing permissions, a 404, or a name GitHub cannot have yield `none`. Every
 * other failure throws a GitHubApiError.
 */
export async function getUserRepositoryPermission(
  token: string,
  owner: string,
  repo: string,
): Promise<'none' | 'read' | 'write'> {
  if (!isGitHubName(owner) || !isGitHubName(repo)) return 'none';
  const what = 'repository request';
  let response: GitHubUserResponse;
  try {
    response = await githubUserGet(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      token,
      what,
    );
  } catch (error) {
    if (error instanceof GitHubApiError && error.kind === 'not-found') {
      return 'none';
    }
    throw error;
  }
  if (!isObjectRecord(response.body)) {
    throw invalidGitHubResponse(what, response.status);
  }
  const permissions = response.body.permissions;
  if (!isObjectRecord(permissions)) return 'none';
  if (permissions.push === true) return 'write';
  if (permissions.pull === true) return 'read';
  return 'none';
}

// ---------------------------------------------------------------------------
// User-token repository transport (REG-3021): repository lookup and listing,
// the head of a branch, one file at a pinned ref, and repository creation.
// Every read throws a typed GitHubApiError on failure; only a lookup-only 404
// (a repository or branch that is not there) maps to null/absent. Names and
// ids are validated before they reach a route; each route segment is encoded.
// ---------------------------------------------------------------------------

/** The user's effective permission on a repository. */
export type GitHubRepositoryPermission = 'none' | 'read' | 'write' | 'admin';

export interface GitHubUserRepositoryOwner {
  /** Canonical GitHub account id. */
  id: string;
  login: string;
  type: 'User' | 'Organization';
}

/** A repository as the signed-in user's token sees it (runtime-validated). */
export interface GitHubUserRepository {
  /** Immutable GitHub repository id, as a canonical decimal string. */
  id: string;
  owner: GitHubUserRepositoryOwner;
  name: string;
  /** Always `${owner.login}/${name}`. */
  fullName: string;
  private: boolean;
  visibility: RepositoryVisibility;
  defaultBranch: string | null;
  archived: boolean;
  /** Capped by what `push` allows: `admin` only together with `push`. */
  permission: GitHubRepositoryPermission;
  description: string | null;
  /** Last push (or, before any push, last update) as ISO 8601. */
  updatedAt: string | null;
}

const MAX_BRANCH_NAME_LENGTH = 255;
const COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function isBranchName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_BRANCH_NAME_LENGTH &&
    !hasControlCharacter(value)
  );
}

function isCommitSha(value: unknown): value is string {
  return typeof value === 'string' && COMMIT_SHA.test(value);
}

function isRepositoryVisibility(value: unknown): value is RepositoryVisibility {
  return GITHUB_REPOSITORY_VISIBILITIES.some(
    (visibility) => visibility === value,
  );
}

function readRepositoryPermission(value: unknown): GitHubRepositoryPermission {
  if (!isObjectRecord(value)) return 'none';
  if (value.push === true) return value.admin === true ? 'admin' : 'write';
  return value.pull === true ? 'read' : 'none';
}

/** `visibility` when present and consistent with `private`, else derived. */
function readRepositoryVisibility(
  isPrivate: boolean,
  declared: unknown,
): RepositoryVisibility | null {
  if (declared === undefined || declared === null) {
    return isPrivate ? 'private' : 'public';
  }
  if (!isRepositoryVisibility(declared)) return null;
  return (declared === 'public') === !isPrivate ? declared : null;
}

function parseRepositoryOwner(
  value: unknown,
): GitHubUserRepositoryOwner | null {
  if (!isObjectRecord(value)) return null;
  const id = parseGitHubId(value.id);
  const login = value.login;
  const type = value.type;
  if (
    id === null ||
    typeof login !== 'string' ||
    !isGitHubOwnerLogin(login) ||
    (type !== 'User' && type !== 'Organization')
  ) {
    return null;
  }
  return { id, login, type };
}

/** A repository payload, or null when it is not a well-formed repository. */
function parseUserRepository(value: unknown): GitHubUserRepository | null {
  if (!isObjectRecord(value)) return null;
  const id = parseGitHubId(value.id);
  const owner = parseRepositoryOwner(value.owner);
  const name = value.name;
  const isPrivate = value.private;
  const archived = value.archived;
  const rawBranch = value.default_branch;
  if (
    id === null ||
    owner === null ||
    typeof name !== 'string' ||
    !isGitHubRepositoryName(name) ||
    value.full_name !== `${owner.login}/${name}` ||
    typeof isPrivate !== 'boolean' ||
    typeof archived !== 'boolean' ||
    (rawBranch !== undefined && rawBranch !== null && !isBranchName(rawBranch))
  ) {
    return null;
  }
  const visibility = readRepositoryVisibility(isPrivate, value.visibility);
  if (visibility === null) return null;
  return {
    id,
    owner,
    name,
    fullName: `${owner.login}/${name}`,
    private: isPrivate,
    visibility,
    defaultBranch: typeof rawBranch === 'string' ? rawBranch : null,
    archived,
    permission: readRepositoryPermission(value.permissions),
    description:
      typeof value.description === 'string' && value.description !== ''
        ? value.description
        : null,
    updatedAt:
      readTimestamp(value.pushed_at) ?? readTimestamp(value.updated_at),
  };
}

async function lookupUserRepository(
  token: string,
  path: string,
): Promise<GitHubUserRepository | null> {
  const what = 'repository request';
  let response: GitHubUserResponse;
  try {
    response = await githubUserGet(path, token, what);
  } catch (error) {
    if (error instanceof GitHubApiError && error.kind === 'not-found') {
      return null;
    }
    throw error;
  }
  const repository = parseUserRepository(response.body);
  if (repository === null) throw invalidGitHubResponse(what, response.status);
  return repository;
}

/**
 * Read one repository by owner and name with the user's token. `null` for a
 * 404 or for a name GitHub cannot have (no request is sent). GitHub follows a
 * rename or transfer, so the returned `fullName` can differ from the request:
 * callers pin identity by `id` and compare.
 */
export async function getUserRepository(
  token: string,
  owner: string,
  repo: string,
): Promise<GitHubUserRepository | null> {
  if (!isGitHubOwnerLogin(owner) || !isGitHubRepositoryName(repo)) return null;
  return lookupUserRepository(
    token,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
  );
}

/**
 * Read one repository by its immutable id with the user's token. `null` for a
 * 404 or for an id that is not canonical (no request is sent); a repository
 * answering with another id is an invalid response.
 */
export async function getUserRepositoryById(
  token: string,
  id: string,
): Promise<GitHubUserRepository | null> {
  if (!isCanonicalGitHubId(id)) return null;
  const repository = await lookupUserRepository(
    token,
    `/repositories/${encodeURIComponent(id)}`,
  );
  if (repository !== null && repository.id !== id) {
    throw invalidGitHubResponse('repository request', 200);
  }
  return repository;
}

/** One page of the repositories an installation exposes to the user. */
export interface GitHubUserInstallationRepositoryPage {
  repositories: GitHubUserRepository[];
  repositorySelection: 'all' | 'selected' | null;
  /** GitHub's total across every page. */
  totalCount: number;
  /** The next `page` number from the `Link` header; null on the last page. */
  nextPage: number | null;
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isInteger(value) && value > 0
    ? value
    : fallback;
}

/**
 * List the repositories of one installation that the user can access, one
 * page at a time (`GET /user/installations/{id}/repositories`; no server-side
 * search). Never a partial page: a malformed row, an unreadable total or a
 * next link that does not advance throws `invalid-response`. An installation
 * id that cannot exist throws `not-found` without a request.
 */
export async function listUserInstallationRepositories(
  token: string,
  installationId: string,
  options: { page?: number; perPage?: number } = {},
): Promise<GitHubUserInstallationRepositoryPage> {
  const what = 'installation repositories request';
  if (!isCanonicalGitHubId(installationId)) {
    throw new GitHubApiError(
      `GitHub ${what} failed: invalid installation id`,
      404,
      false,
      'not-found',
    );
  }
  const page = positiveInteger(options.page, 1);
  const perPage = Math.min(
    GITHUB_INSTALLATION_REPOSITORIES_MAX_PER_PAGE,
    positiveInteger(
      options.perPage,
      GITHUB_INSTALLATION_REPOSITORIES_MAX_PER_PAGE,
    ),
  );
  const pathname = `/user/installations/${encodeURIComponent(installationId)}/repositories`;
  const response = await githubUserGet(
    `${pathname}?per_page=${perPage}&page=${page}`,
    token,
    what,
  );
  const body = response.body;
  const totalCount = isObjectRecord(body) ? body.total_count : undefined;
  const rows = isObjectRecord(body) ? body.repositories : undefined;
  if (
    !isObjectRecord(body) ||
    typeof totalCount !== 'number' ||
    !Number.isSafeInteger(totalCount) ||
    totalCount < 0 ||
    !Array.isArray(rows)
  ) {
    throw invalidGitHubResponse(what, response.status);
  }
  const rowList: readonly unknown[] = rows;
  const repositories: GitHubUserRepository[] = [];
  for (const row of rowList) {
    const repository = parseUserRepository(row);
    if (repository === null) throw invalidGitHubResponse(what, response.status);
    repositories.push(repository);
  }
  const nextPage = readUserNextPage(
    response.headers.get('link'),
    response.status,
    what,
    pathname,
  );
  if (nextPage !== null && nextPage <= page) {
    throw invalidGitHubResponse(what, response.status);
  }
  const selection = body.repository_selection;
  return {
    repositories,
    repositorySelection:
      selection === 'all' || selection === 'selected' ? selection : null,
    totalCount,
    nextPage,
  };
}

/** The head commit of a branch. */
export interface GitHubBranchHead {
  /** The branch as GitHub resolved it (a renamed branch is redirected). */
  name: string;
  /** 40 (SHA-1) or 64 (SHA-256) lower-case hex characters. */
  commitSha: string;
}

/**
 * Read the head commit of one branch with the user's token. The branch is one
 * encoded route segment, so names with slashes work. `null` for a 404 or for a
 * lookup that cannot match (no request is sent); a rename redirect is followed
 * and reported through `name`.
 */
export async function getRepositoryBranchHead(
  token: string,
  owner: string,
  repo: string,
  branch: string,
): Promise<GitHubBranchHead | null> {
  if (
    !isGitHubOwnerLogin(owner) ||
    !isGitHubRepositoryName(repo) ||
    !isBranchName(branch)
  ) {
    return null;
  }
  const what = 'repository branch request';
  let response: GitHubUserResponse;
  try {
    response = await githubUserGet(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches/${encodeURIComponent(branch)}`,
      token,
      what,
    );
  } catch (error) {
    if (error instanceof GitHubApiError && error.kind === 'not-found') {
      return null;
    }
    throw error;
  }
  const body = response.body;
  const commit = isObjectRecord(body) ? body.commit : undefined;
  const name = isObjectRecord(body) ? body.name : undefined;
  const sha = isObjectRecord(commit) ? commit.sha : undefined;
  if (!isBranchName(name) || !isCommitSha(sha)) {
    throw invalidGitHubResponse(what, response.status);
  }
  return { name, commitSha: sha };
}

/** The most decoded bytes a repository file read returns (1 MiB). */
export const GITHUB_FILE_CONTENT_MAX_BYTES = 1024 * 1024;
/**
 * The response budget for a file read: the base64 form of the byte limit with
 * 5% for line breaks and escaping, plus room for the metadata fields.
 */
const FILE_CONTENT_MAX_RESPONSE_BYTES =
  Math.ceil(Math.ceil(GITHUB_FILE_CONTENT_MAX_BYTES / 3) * 4 * 1.05) +
  16 * 1024;

/** What a path resolved to when it is not a regular file. */
export type GitHubRepositoryFileEntry =
  | 'directory'
  | 'symlink'
  | 'submodule'
  | 'other';

export type GitHubRepositoryFileContent =
  | {
      kind: 'file';
      /** The decoded file, at most {@link GITHUB_FILE_CONTENT_MAX_BYTES}. */
      bytes: Uint8Array;
      size: number;
      /** The blob's object id. */
      sha: string;
    }
  /** The path does not exist (a 404). */
  | { kind: 'absent' }
  | { kind: 'not-a-file'; entry: GitHubRepositoryFileEntry }
  | { kind: 'unsupported-encoding' }
  | { kind: 'too-large' };

function isRepositoryFilePath(path: string): boolean {
  return path
    .split('/')
    .every(
      (segment) =>
        segment !== '' &&
        segment !== '.' &&
        segment !== '..' &&
        !segment.includes('\\') &&
        !hasControlCharacter(segment),
    );
}

const BASE64_CONTENT = /^[A-Za-z0-9+/]*={0,2}$/;

/** The bytes of GitHub's line-wrapped base64, or null when it is not valid. */
function decodeBase64Content(
  content: string,
  maxBytes: number,
): Uint8Array | null {
  const encoded = content.replace(/[\r\n]/g, '');
  if (encoded.length % 4 !== 0 || !BASE64_CONTENT.test(encoded)) return null;
  const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
  if ((encoded.length / 4) * 3 - padding > maxBytes) return null;
  return new Uint8Array(Buffer.from(encoded, 'base64'));
}

function readFileContent(
  response: GitHubUserResponse,
  path: string,
): GitHubRepositoryFileContent {
  const what = 'repository content request';
  const body = response.body;
  if (Array.isArray(body)) return { kind: 'not-a-file', entry: 'directory' };
  if (!isObjectRecord(body) || typeof body.type !== 'string') {
    throw invalidGitHubResponse(what, response.status);
  }
  if (body.type === 'dir') return { kind: 'not-a-file', entry: 'directory' };
  if (body.type === 'symlink' || body.type === 'submodule') {
    return { kind: 'not-a-file', entry: body.type };
  }
  // GitHub resolves a symlink to a file in the same repository by answering
  // with the target; only the requested path itself counts as that file.
  if (body.type !== 'file' || body.path !== path) {
    return { kind: 'not-a-file', entry: 'other' };
  }
  const size = body.size;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
    throw invalidGitHubResponse(what, response.status);
  }
  if (size > GITHUB_FILE_CONTENT_MAX_BYTES) return { kind: 'too-large' };
  if (body.encoding !== 'base64') return { kind: 'unsupported-encoding' };
  const sha = body.sha;
  const content = body.content;
  if (!isCommitSha(sha) || typeof content !== 'string') {
    throw invalidGitHubResponse(what, response.status);
  }
  const bytes = decodeBase64Content(content, GITHUB_FILE_CONTENT_MAX_BYTES);
  if (bytes === null || bytes.length !== size) {
    throw invalidGitHubResponse(what, response.status);
  }
  return { kind: 'file', bytes, size, sha };
}

/**
 * Read one file at a pinned ref (`GET /repos/{owner}/{repo}/contents/{path}`).
 * The response is bounded before it is buffered, and the decoded file to
 * {@link GITHUB_FILE_CONTENT_MAX_BYTES}. A 404 is `absent`; a directory,
 * symlink, submodule, unsupported encoding or oversize file is its own typed
 * result, never `absent`. `path` is a relative path of non-empty segments
 * without `.`/`..`; `ref` is a commit id or ref name. Arguments that cannot
 * be valid throw a RangeError before any request. The 404 for a ref that does
 * not exist is indistinguishable from a missing path, so callers pin `ref` to
 * a commit they just resolved.
 */
export async function getRepositoryFileContent(
  token: string,
  owner: string,
  repo: string,
  path: string,
  ref: string,
): Promise<GitHubRepositoryFileContent> {
  if (
    !isGitHubOwnerLogin(owner) ||
    !isGitHubRepositoryName(repo) ||
    !isRepositoryFilePath(path) ||
    !isBranchName(ref)
  ) {
    throw new RangeError('GitHub repository file reference is invalid');
  }
  const encodedPath = path
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  let response: GitHubUserResponse;
  try {
    response = await githubUserRequest(
      'GET',
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`,
      token,
      'repository content request',
      { maxBodyBytes: FILE_CONTENT_MAX_RESPONSE_BYTES },
    );
  } catch (error) {
    if (error instanceof GitHubApiError) {
      if (error.kind === 'not-found') return { kind: 'absent' };
      if (error.kind === 'too-large') return { kind: 'too-large' };
    }
    throw error;
  }
  return readFileContent(response, path);
}

// ---------------------------------------------------------------------------
// Repository creation (REG-3021). Creating is the one non-idempotent call:
// GitHub has no idempotency key, so a POST is sent at most once and its
// outcome is modelled so a caller can tell a definitive pre-creation refusal
// from a request that may have created the repository.
// ---------------------------------------------------------------------------

/** The installation evidence the creation preconditions are decided from. */
export type GitHubRepositoryCreationEvidence = Pick<
  GitHubUserInstallation,
  | 'accountId'
  | 'accountLogin'
  | 'accountType'
  | 'repositorySelection'
  | 'suspended'
  | 'repositoryCreationPermission'
>;

/**
 * Whether the user can create a repository under this installation's owner,
 * from fresh installation evidence and the authenticated `githubAccountId`.
 * Order: a personal account that is not the signed-in user is OWNER_MISMATCH
 * (another person's installation never authorizes creating under them); a
 * suspended or selected-repositories installation is NEEDS_INSTALL (a new
 * repository would be invisible to it); a missing creation grant is
 * NEEDS_APPROVAL. The Connect minimum (`permissionsApproved`) and the live
 * organization policy are separate: READY is not a promise GitHub accepts.
 */
export function evaluateRepositoryCreationCapability(
  installation: GitHubRepositoryCreationEvidence,
  githubAccountId: string,
): GitHubRepositoryCreationCapabilityState {
  if (
    installation.accountType === 'User' &&
    (!isCanonicalGitHubId(githubAccountId) ||
      installation.accountId !== githubAccountId)
  ) {
    return 'OWNER_MISMATCH';
  }
  if (installation.suspended || installation.repositorySelection !== 'all') {
    return 'NEEDS_INSTALL';
  }
  return installation.repositoryCreationPermission ? 'READY' : 'NEEDS_APPROVAL';
}

export interface CreateUserRepositoryInput {
  /** Fresh evidence for the installation of the owner to create under. */
  installation: GitHubRepositoryCreationEvidence;
  /** The authenticated GitHub user's id (`githubAccountId`). */
  githubAccountId: string;
  name: string;
  private: boolean;
  description?: string | null;
}

/** Why nothing was sent: a precondition or the input failed first. */
export type GitHubRepositoryCreateRefusal =
  | Exclude<GitHubRepositoryCreationCapabilityState, 'READY'>
  | 'INVALID_NAME'
  | 'INVALID_DESCRIPTION';

/** A definitive refusal by GitHub (a 4xx): no repository was created. */
export type GitHubRepositoryCreateRejection =
  | 'unauthorized'
  | 'forbidden'
  | 'rate-limited'
  | 'not-found'
  | 'name-taken'
  | 'validation'
  | 'other';

/** Why the repository may or may not exist after the request was sent. */
export type GitHubRepositoryCreateAmbiguity =
  | 'network'
  | 'server-error'
  | 'redirect'
  | 'invalid-response';

/**
 * The outcome of {@link createUserRepository}. `created` carries the trusted
 * repository; `refused` means nothing was sent; `rejected` is GitHub's
 * definitive refusal; `ambiguous` means the request was sent and the
 * repository may exist (timeout or network failure, 408 or 5xx, a refused
 * redirect, or a success response that is unreadable or does not match the
 * request). Callers must not retry the POST after `ambiguous`.
 */
export type GitHubRepositoryCreateResult =
  | { outcome: 'created'; repository: GitHubUserRepository }
  | { outcome: 'refused'; reason: GitHubRepositoryCreateRefusal }
  | {
      outcome: 'rejected';
      reason: GitHubRepositoryCreateRejection;
      error: GitHubApiError;
    }
  | {
      outcome: 'ambiguous';
      reason: GitHubRepositoryCreateAmbiguity;
      error: GitHubApiError;
    };

function rejectionReason(
  error: GitHubApiError,
): GitHubRepositoryCreateRejection {
  if (error instanceof GitHubValidationError) {
    return error.validation === 'name-taken' ? 'name-taken' : 'validation';
  }
  switch (error.kind) {
    case 'unauthorized':
    case 'forbidden':
    case 'rate-limited':
    case 'not-found':
      return error.kind;
    default:
      return 'other';
  }
}

/**
 * Sort a failed POST: network, 408, 5xx, 3xx (never followed) and unreadable
 * responses may have created the repository; any other 4xx is a definitive
 * refusal. A rate limit is a 4xx and stays a refusal.
 */
function classifyCreateFailure(
  error: GitHubApiError,
): GitHubRepositoryCreateResult {
  const { status, kind } = error;
  const ambiguous = (
    reason: GitHubRepositoryCreateAmbiguity,
  ): GitHubRepositoryCreateResult => ({ outcome: 'ambiguous', reason, error });
  if (kind === 'network' || status === 408) return ambiguous('network');
  if (kind === 'server-error') return ambiguous('server-error');
  if (status >= 300 && status < 400) return ambiguous('redirect');
  if (kind === 'invalid-response' || kind === 'too-large') {
    return ambiguous('invalid-response');
  }
  if (status >= 400 && status < 500) {
    return { outcome: 'rejected', reason: rejectionReason(error), error };
  }
  return ambiguous('invalid-response');
}

/** Whether a created repository is the one the request described. */
function isRequestedRepository(
  repository: GitHubUserRepository,
  input: CreateUserRepositoryInput,
): boolean {
  return (
    repository.owner.id === input.installation.accountId &&
    repository.owner.type === input.installation.accountType &&
    repository.name.toLowerCase() === input.name.toLowerCase() &&
    repository.private === input.private
  );
}

/**
 * Create a repository (with an initial commit) under the installation's owner
 * with the user's token: `POST /orgs/{org}/repos` for an organization,
 * `POST /user/repos` for the signed-in user. The creation preconditions (see
 * {@link evaluateRepositoryCreationCapability}) and the name and description
 * are checked first; a failure is `refused` and nothing is sent. The POST is
 * sent once with manual redirects and never retried. Only GitHub-originated
 * outcomes are classified: any other throw is a defect, and because the
 * request may have been sent callers must treat it as ambiguous.
 */
export async function createUserRepository(
  token: string,
  input: CreateUserRepositoryInput,
): Promise<GitHubRepositoryCreateResult> {
  const { installation } = input;
  const capability = evaluateRepositoryCreationCapability(
    installation,
    input.githubAccountId,
  );
  if (capability !== 'READY') return { outcome: 'refused', reason: capability };
  if (!isGitHubRepositoryName(input.name)) {
    return { outcome: 'refused', reason: 'INVALID_NAME' };
  }
  const description = input.description?.trim() ?? '';
  if (
    description.length > GITHUB_REPOSITORY_DESCRIPTION_MAX_LENGTH ||
    hasControlCharacter(description)
  ) {
    return { outcome: 'refused', reason: 'INVALID_DESCRIPTION' };
  }

  const what = 'repository creation request';
  const path =
    installation.accountType === 'User'
      ? '/user/repos'
      : `/orgs/${encodeURIComponent(installation.accountLogin)}/repos`;
  let response: GitHubUserResponse;
  try {
    response = await githubUserRequest('POST', path, token, what, {
      body: {
        name: input.name,
        private: input.private,
        ...(description === '' ? {} : { description }),
        auto_init: true,
      },
      timeoutMs: GITHUB_REPOSITORY_CREATE_TIMEOUT_MS,
    });
  } catch (error) {
    if (error instanceof GitHubApiError) return classifyCreateFailure(error);
    throw error;
  }
  const repository = parseUserRepository(response.body);
  if (repository === null || !isRequestedRepository(repository, input)) {
    return {
      outcome: 'ambiguous',
      reason: 'invalid-response',
      error: invalidGitHubResponse(what, response.status),
    };
  }
  return { outcome: 'created', repository };
}

// ---------------------------------------------------------------------------
// Checkpoint ref cleanup (REG-3022 C4, D8)
// ---------------------------------------------------------------------------

/**
 * The only refs web ever deletes: a cloud worktree's legacy checkpoint alias
 * or immutable `checkpoints/<sha>` ref (named here without its
 * `refs/` prefix, as GitHub's ref routes take it). Never a branch or a tag.
 */
const CANOPY_CHECKPOINT_REF =
  /^canopy\/worktrees\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}\/(?:checkpoint|checkpoints\/[0-9a-f]{40})$/;

/** The most a ref lookup buffers: a handful of refs under one exact prefix. */
const REF_LOOKUP_MAX_BYTES = 64 * 1024;
/** A full sandbox namespace is larger; an oversized list remains a failure. */
const CHECKPOINT_NAMESPACE_LOOKUP_MAX_BYTES = 1024 * 1024;

/** What deleting one checkpoint ref found. */
export type GitHubRefDeletion = 'deleted' | 'absent';

function refRoute(ref: string): string {
  return ref.split('/').map(encodeURIComponent).join('/');
}

/**
 * Lists the complete legacy and immutable checkpoint namespace of one sandbox.
 * GitHub matching-refs does not paginate; an oversized or malformed response
 * fails closed. Prefix neighbors and unrelated refs are never deletion targets.
 */
export async function listRepositoryCheckpointRefs(
  token: string,
  owner: string,
  repo: string,
  sandboxId: string,
): Promise<readonly string[]> {
  if (
    !isGitHubOwnerLogin(owner) ||
    !isGitHubRepositoryName(repo) ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(sandboxId)
  ) {
    throw new Error(
      'Only a canopy worktree checkpoint namespace can be listed.',
    );
  }
  const prefix = `canopy/worktrees/${sandboxId}/`;
  const response = await githubUserRequest(
    'GET',
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/matching-refs/${refRoute(prefix)}`,
    token,
    'repository checkpoint ref lookup',
    { maxBodyBytes: CHECKPOINT_NAMESPACE_LOOKUP_MAX_BYTES },
  );
  if (!Array.isArray(response.body)) {
    throw invalidGitHubResponse(
      'repository checkpoint ref lookup',
      response.status,
    );
  }
  const refs: string[] = [];
  for (const row of response.body) {
    if (
      !isObjectRecord(row) ||
      typeof row.ref !== 'string' ||
      !row.ref.startsWith('refs/') ||
      row.ref.length <= 5
    ) {
      throw invalidGitHubResponse(
        'repository checkpoint ref lookup',
        response.status,
      );
    }
    const ref = row.ref.slice(5);
    if (ref.startsWith(prefix) && CANOPY_CHECKPOINT_REF.test(ref))
      refs.push(ref);
  }
  return [...new Set(refs)];
}

/**
 * Whether the repository answers without the exact ref. Throws a typed
 * GitHubApiError when it does not answer (no access is not absence) or its
 * answer is unreadable.
 */
async function refIsAbsent(
  token: string,
  repositoryPath: string,
  ref: string,
): Promise<boolean> {
  const what = 'repository ref lookup';
  const response = await githubUserRequest(
    'GET',
    `${repositoryPath}/git/matching-refs/${refRoute(ref)}`,
    token,
    what,
    { maxBodyBytes: REF_LOOKUP_MAX_BYTES },
  );
  if (!Array.isArray(response.body)) {
    throw invalidGitHubResponse(what, response.status);
  }
  const rows: readonly unknown[] = response.body;
  const refs = rows.map((row) =>
    isObjectRecord(row) && typeof row.ref === 'string' ? row.ref : null,
  );
  if (refs.includes(null)) throw invalidGitHubResponse(what, response.status);
  // Matching refs are a prefix match: only the exact ref counts.
  return !refs.includes(`refs/${ref}`);
}

/**
 * Deletes one cloud worktree checkpoint ref with the user's token
 * (`DELETE /repos/{owner}/{repo}/git/refs/{ref}`, sent once, never
 * redirected). Only `canopy/worktrees/<sandboxId>/checkpoint` or its immutable
 * `checkpoints/<sha>` namespace is accepted:
 * anything else, a branch or tag included, throws before any request, as
 * does an owner or name GitHub cannot have. The caller derives the ref and
 * resolves `owner`/`repo` from the repository's immutable id first.
 *
 * `deleted` on a 204. A 404 or 422 is never taken for success: it is
 * `absent` only when a follow-up lookup proves the repository answers and the
 * exact ref is not in it; a ref still there (a ruleset or protection refused
 * the delete) rethrows the delete's error, and a repository that no longer
 * answers throws that lookup's error. Every other failure throws a typed
 * GitHubApiError (`unauthorized`, `forbidden`, `rate-limited`,
 * `server-error`, `network`).
 */
export async function deleteRepositoryRef(
  token: string,
  owner: string,
  repo: string,
  ref: string,
): Promise<GitHubRefDeletion> {
  if (
    !isGitHubOwnerLogin(owner) ||
    !isGitHubRepositoryName(repo) ||
    !CANOPY_CHECKPOINT_REF.test(ref)
  ) {
    throw new Error('Only a canopy worktree checkpoint ref can be deleted.');
  }
  const repositoryPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  try {
    await githubUserRequest(
      'DELETE',
      `${repositoryPath}/git/refs/${refRoute(ref)}`,
      token,
      'repository ref delete',
    );
    return 'deleted';
  } catch (error) {
    if (
      !(error instanceof GitHubApiError) ||
      (error.status !== 404 && error.status !== 422)
    ) {
      throw error;
    }
    if (await refIsAbsent(token, repositoryPath, ref)) return 'absent';
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Repository-scoped reads for source selection (CAN-PR Phase 03).
// ---------------------------------------------------------------------------

/** Normalized source details for a pull request. */
export interface GitHubPullRequestSource {
  number: number;
  title: string;
  state: 'open' | 'closed';
  merged: boolean;
  draft: boolean;
  headRef: string;
  headSha: string;
  /** Null when the source repository (often a fork) has been deleted. */
  headRepoId: string | null;
  baseRef: string;
  updatedAt: string;
  htmlUrl: string;
}

/** A repository branch and its current commit. */
export interface GitHubRepositoryBranch {
  name: string;
  commitSha: string;
}

/** Page selection shared by repository branch and pull-request listings. */
export interface GitHubAppClientPageOptions {
  page?: number;
  perPage?: number;
}

/** Token permissions required for repository source and branch reads. */
const REPOSITORY_READ_TOKEN_PERMISSIONS = {
  metadata: 'read',
  contents: 'read',
  pull_requests: 'read',
} as const;

const repositoryReadTokenCache = new Map<string, CachedInstallationToken>();
const GITHUB_REPOSITORY_READ_MAX_PER_PAGE = 100;

function isAbortError(error: unknown): boolean {
  return (
    isRecord(error) &&
    (error.name === 'AbortError' || error.name === 'TimeoutError')
  );
}

function repositoryReadTokenFailure(error: unknown): GitHubApiError {
  if (error instanceof GitHubInstallationTokenError) return error;
  if (error instanceof GitHubApiError) return error;
  if (isAbortError(error)) {
    return new GitHubApiError(
      'GitHub installation token request failed: network',
      0,
      false,
      'network',
    );
  }
  if (
    error instanceof SyntaxError ||
    (error instanceof Error &&
      error.message.startsWith('GitHub installation token response'))
  ) {
    return new GitHubApiError(
      'GitHub installation token response is invalid',
      0,
      false,
      'invalid-response',
    );
  }
  if (error instanceof TypeError) {
    return new GitHubApiError(
      'GitHub installation token request failed: network',
      0,
      false,
      'network',
    );
  }
  if (
    error instanceof Error &&
    error.message === 'GitHub App credentials are not configured'
  ) {
    return new GitHubApiError(
      'GitHub App credentials are not configured',
      0,
      false,
      'other',
    );
  }
  return new GitHubApiError(
    'GitHub installation token request failed',
    0,
    false,
    'other',
  );
}

async function mintRepositoryReadToken(
  installationId: number,
  owner: string,
  repo: string,
): Promise<string> {
  const cacheKey = JSON.stringify([
    installationId,
    owner.toLowerCase(),
    repo.toLowerCase(),
  ]);
  try {
    return await mintCachedInstallationToken(
      installationId,
      repositoryReadTokenCache,
      cacheKey,
      REPOSITORY_READ_TOKEN_PERMISSIONS,
      [repo],
    );
  } catch (error) {
    throw repositoryReadTokenFailure(error);
  }
}

function normalizedPageOptions(options: GitHubAppClientPageOptions): {
  page: number;
  perPage: number;
} {
  const page =
    options.page !== undefined &&
    Number.isInteger(options.page) &&
    options.page > 0
      ? options.page
      : 1;
  const requestedPerPage =
    options.perPage !== undefined &&
    Number.isInteger(options.perPage) &&
    options.perPage > 0
      ? options.perPage
      : GITHUB_REPOSITORY_READ_MAX_PER_PAGE;
  return {
    page,
    perPage: Math.min(GITHUB_REPOSITORY_READ_MAX_PER_PAGE, requestedPerPage),
  };
}

function repositoryReadTransportError(
  what: string,
  error: unknown,
): GitHubApiError {
  if (error instanceof GitHubApiError) return error;
  if (error instanceof TypeError || isAbortError(error)) {
    return new GitHubApiError(
      `GitHub ${what} request failed: network`,
      0,
      false,
      'network',
    );
  }
  return new GitHubApiError(`GitHub ${what} request failed`, 0, false, 'other');
}

async function repositoryReadJson(
  path: string,
  token: string,
  what: string,
): Promise<{ body: unknown; status: number }> {
  let response: Response;
  try {
    response = await githubFetch(path, `token ${token}`);
  } catch (error) {
    throw repositoryReadTransportError(what, error);
  }
  if (!response.ok) {
    throw await githubApiErrorFromResponse(what, response);
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw invalidGitHubResponse(what, response.status);
  }
  return { body, status: response.status };
}

function normalizedMergedValue(
  data: Record<string, unknown>,
  state: 'open' | 'closed',
  allowOmittedForOpen: boolean,
): boolean | null {
  if (Object.prototype.hasOwnProperty.call(data, 'merged')) {
    return typeof data.merged === 'boolean' ? data.merged : null;
  }
  if (Object.prototype.hasOwnProperty.call(data, 'merged_at')) {
    if (typeof data.merged_at === 'string') return true;
    if (data.merged_at === null) return false;
    return null;
  }
  return allowOmittedForOpen && state === 'open' ? false : null;
}

function normalizePullRequestSource(
  value: unknown,
  allowOmittedMerged: boolean,
): GitHubPullRequestSource | null {
  if (!isRecord(value)) return null;

  const number = readNumber(value, 'number');
  const title = readString(value, 'title');
  const state = value.state;
  const draft = value.draft;
  const head = value.head;
  const base = value.base;
  const updatedAt = readString(value, 'updated_at');
  const htmlUrl = readString(value, 'html_url');
  if (
    number === null ||
    !Number.isInteger(number) ||
    number <= 0 ||
    title === null ||
    title.length === 0 ||
    (state !== 'open' && state !== 'closed') ||
    typeof draft !== 'boolean' ||
    !isRecord(head) ||
    !isRecord(base) ||
    updatedAt === null ||
    updatedAt.length === 0 ||
    htmlUrl === null ||
    htmlUrl.length === 0
  ) {
    return null;
  }

  const headRef = readString(head, 'ref');
  const headSha = readString(head, 'sha');
  const baseRef = readString(base, 'ref');
  if (
    headRef === null ||
    headRef.length === 0 ||
    headSha === null ||
    headSha.length === 0 ||
    baseRef === null ||
    baseRef.length === 0
  ) {
    return null;
  }

  let headRepoId: string | null;
  if (head.repo === null) {
    headRepoId = null;
  } else if (isRecord(head.repo)) {
    headRepoId = parseGitHubId(head.repo.id);
    if (headRepoId === null) return null;
  } else {
    return null;
  }

  const normalizedState = state;
  const merged = normalizedMergedValue(
    value,
    normalizedState,
    allowOmittedMerged,
  );
  if (merged === null) return null;

  return {
    number,
    title,
    state: normalizedState,
    merged,
    draft,
    headRef,
    headSha,
    headRepoId,
    baseRef,
    updatedAt,
    htmlUrl,
  };
}

/**
 * Read and normalize authoritative pull-request source details using a
 * repository-scoped installation token. Token-mint failures remain typed as
 * GitHubInstallationTokenError so their status cannot be mistaken for a PR
 * resource failure.
 */
export async function fetchPullRequestSource(
  installationId: number,
  owner: string,
  repo: string,
  number: number,
): Promise<GitHubPullRequestSource> {
  const token = await mintRepositoryReadToken(installationId, owner, repo);
  const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}`;
  const result = await repositoryReadJson(
    path,
    token,
    'pull request source request',
  );
  const source = normalizePullRequestSource(result.body, false);
  if (source === null) {
    throw invalidGitHubResponse('pull request source request', result.status);
  }
  return source;
}

/** List branches of a repository, with GitHub's page-size limit enforced. */
export async function listRepositoryBranches(
  installationId: number,
  owner: string,
  repo: string,
  options: GitHubAppClientPageOptions = {},
): Promise<GitHubRepositoryBranch[]> {
  const token = await mintRepositoryReadToken(installationId, owner, repo);
  const { page, perPage } = normalizedPageOptions(options);
  const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches?per_page=${perPage}&page=${page}`;
  const result = await repositoryReadJson(
    path,
    token,
    'repository branches request',
  );
  if (!Array.isArray(result.body)) {
    throw invalidGitHubResponse('repository branches request', result.status);
  }

  const branches: GitHubRepositoryBranch[] = [];
  for (const row of result.body) {
    if (!isRecord(row) || !isRecord(row.commit)) {
      throw invalidGitHubResponse('repository branches request', result.status);
    }
    const name = readString(row, 'name');
    const commitSha = readString(row.commit, 'sha');
    if (
      name === null ||
      name.length === 0 ||
      commitSha === null ||
      commitSha.length === 0
    ) {
      throw invalidGitHubResponse('repository branches request', result.status);
    }
    branches.push({ name, commitSha });
  }
  return branches;
}

/** List open pull requests in GitHub's most-recently-updated order. */
export async function listOpenPullRequests(
  installationId: number,
  owner: string,
  repo: string,
  options: GitHubAppClientPageOptions = {},
): Promise<GitHubPullRequestSource[]> {
  const token = await mintRepositoryReadToken(installationId, owner, repo);
  const { page, perPage } = normalizedPageOptions(options);
  const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?state=open&sort=updated&direction=desc&per_page=${perPage}&page=${page}`;
  const result = await repositoryReadJson(
    path,
    token,
    'open pull requests request',
  );
  if (!Array.isArray(result.body)) {
    throw invalidGitHubResponse('open pull requests request', result.status);
  }

  const pullRequests: GitHubPullRequestSource[] = [];
  for (const row of result.body) {
    const source = normalizePullRequestSource(row, true);
    if (source === null) {
      throw invalidGitHubResponse('open pull requests request', result.status);
    }
    if (source.state !== 'open') continue;
    pullRequests.push(source);
  }
  return pullRequests;
}

// ---------------------------------------------------------------------------
// Pull request review writes: packaged code reviews posted as the App. Every
// write mints the repository-scoped `pull_requests: write` comment token.
// Failures are typed GitHubApiErrors that never carry a token or a response
// body; a timeout or transport failure is status 0 with kind `network`, so
// the publisher can tell "may have been posted" from an HTTP refusal.
// ---------------------------------------------------------------------------

/** One inline comment in GitHub's review POST shape. */
export interface GitHubReviewCommentInput {
  path: string;
  body: string;
  line?: number;
  start_line?: number;
  side?: 'LEFT' | 'RIGHT';
  start_side?: 'LEFT' | 'RIGHT';
}

export interface GitHubCreatedReview {
  /** REST database id, as a decimal string. */
  id: string;
  nodeId: string;
  htmlUrl: string;
}

export interface GitHubPullRequestHead {
  headSha: string;
  state: 'open' | 'closed';
  merged: boolean;
}

export interface GitHubReviewThreadOwnership {
  prNumber: number;
  /** `owner/name`, as GitHub reports it. */
  repositoryFullName: string;
  /** Whether the thread's first comment was written by this App. */
  authoredByApp: boolean;
}

function repoPath(owner: string, repo: string): string {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

/** The review write token; a mint failure keeps its status (403/404/422). */
async function mintReviewWriteToken(
  installationId: number,
  owner: string,
  repo: string,
): Promise<string> {
  try {
    return await mintCommentToken(installationId, owner, repo);
  } catch (error) {
    throw repositoryReadTokenFailure(error);
  }
}

/** A review write's request, with transport failures typed as `network`. */
async function reviewWriteFetch(
  what: string,
  path: string,
  token: string,
  init: { method: string; body: unknown; timeoutMs?: number },
): Promise<Response> {
  try {
    return await githubFetch(path, `token ${token}`, init);
  } catch (error) {
    throw repositoryReadTransportError(what, error);
  }
}

async function reviewWriteJson(
  what: string,
  response: Response,
): Promise<Record<string, unknown>> {
  if (!response.ok) {
    throw await githubApiErrorFromResponse(what, response);
  }
  let data: unknown;
  try {
    data = await response.json();
  } catch (error) {
    throw repositoryReadTransportError(what, error);
  }
  if (!isRecord(data)) {
    throw new GitHubApiError(
      `GitHub ${what} response was not an object`,
      response.status,
      false,
      'invalid-response',
    );
  }
  return data;
}

/**
 * Mint (or reuse) the repository-scoped review write token, so the publisher
 * learns that the App can write before it claims an idempotency key.
 */
export async function prepareReviewWriteToken(
  installationId: number,
  owner: string,
  repo: string,
): Promise<void> {
  await mintReviewWriteToken(installationId, owner, repo);
}

/** Submit one pull request review (COMMENT or APPROVE) as the App. */
export async function createPullRequestReview(
  installationId: number,
  owner: string,
  repo: string,
  prNumber: number,
  review: {
    commitId?: string;
    body: string;
    event: 'COMMENT' | 'APPROVE';
    comments: readonly GitHubReviewCommentInput[];
  },
): Promise<GitHubCreatedReview> {
  const what = 'pull request review';
  const token = await mintReviewWriteToken(installationId, owner, repo);
  const response = await reviewWriteFetch(
    what,
    `${repoPath(owner, repo)}/pulls/${prNumber}/reviews`,
    token,
    {
      method: 'POST',
      body: {
        body: review.body,
        event: review.event,
        comments: review.comments,
        ...(review.commitId !== undefined
          ? { commit_id: review.commitId }
          : {}),
      },
      timeoutMs: GITHUB_REVIEW_CREATE_TIMEOUT_MS,
    },
  );
  const data = await reviewWriteJson(what, response);
  const id = readNumber(data, 'id');
  if (id === null) {
    throw new GitHubApiError(
      'GitHub pull request review response missing id',
      response.status,
      false,
      'invalid-response',
    );
  }
  return {
    id: String(id),
    nodeId: readString(data, 'node_id') ?? '',
    htmlUrl: readString(data, 'html_url') ?? '',
  };
}

/** A file-level review comment on the PR's head (GitHub's `subject_type: file`). */
export async function createFileReviewComment(
  installationId: number,
  owner: string,
  repo: string,
  prNumber: number,
  comment: { commitId: string; path: string; body: string },
): Promise<void> {
  const what = 'file review comment';
  const token = await mintReviewWriteToken(installationId, owner, repo);
  const response = await reviewWriteFetch(
    what,
    `${repoPath(owner, repo)}/pulls/${prNumber}/comments`,
    token,
    {
      method: 'POST',
      body: {
        body: comment.body,
        commit_id: comment.commitId,
        path: comment.path,
        subject_type: 'file',
      },
    },
  );
  await reviewWriteJson(what, response);
}

/** Reply to an existing review comment's thread. */
export async function replyToReviewComment(
  installationId: number,
  owner: string,
  repo: string,
  prNumber: number,
  commentId: number,
  body: string,
): Promise<void> {
  const what = 'review comment reply';
  const token = await mintReviewWriteToken(installationId, owner, repo);
  const response = await reviewWriteFetch(
    what,
    `${repoPath(owner, repo)}/pulls/${prNumber}/comments/${commentId}/replies`,
    token,
    { method: 'POST', body: { body } },
  );
  await reviewWriteJson(what, response);
}

async function reviewGraphql(
  what: string,
  token: string,
  query: string,
  variables: Record<string, unknown>,
): Promise<Record<string, unknown> | null> {
  const response = await reviewWriteFetch(what, '/graphql', token, {
    method: 'POST',
    body: { query, variables },
  });
  const data = await reviewWriteJson(what, response);
  const payload = data['data'];
  if (isRecord(payload)) {
    return payload;
  }
  // GraphQL reports failures as 200 with `errors` and no `data`.
  throw new GitHubApiError(
    `GitHub ${what} returned no data`,
    response.status,
    false,
    'invalid-response',
  );
}

const REVIEW_THREAD_OWNERSHIP_QUERY = `query($id: ID!) {
  node(id: $id) {
    ... on PullRequestReviewThread {
      pullRequest { number repository { nameWithOwner } }
      comments(first: 1) { nodes { viewerDidAuthor author { __typename login } } }
    }
  }
}`;

function isAppBotLogin(login: string | null): boolean {
  const configured = readGitHubAppSlug();
  if (login === null || configured === null) return false;
  const slug = configured.toLowerCase();
  const normalized = login.toLowerCase();
  return normalized === slug || normalized === `${slug}[bot]`;
}

/**
 * Which PR a review thread belongs to and whether the App wrote its first
 * comment, or `null` when the id is not a review thread the App can see.
 * `viewerDidAuthor` decides authorship; when GitHub omits it, a Bot author
 * whose login is this App's bot login does.
 */
export async function fetchReviewThreadOwnership(
  installationId: number,
  owner: string,
  repo: string,
  threadId: string,
): Promise<GitHubReviewThreadOwnership | null> {
  const token = await mintReviewWriteToken(installationId, owner, repo);
  const data = await reviewGraphql(
    'review thread lookup',
    token,
    REVIEW_THREAD_OWNERSHIP_QUERY,
    { id: threadId },
  );
  const node = data?.['node'];
  if (!isRecord(node)) return null;
  const pullRequest = node['pullRequest'];
  const comments = node['comments'];
  if (!isRecord(pullRequest) || !isRecord(comments)) return null;
  const prNumber = readNumber(pullRequest, 'number');
  const repository = pullRequest['repository'];
  const repositoryFullName = isRecord(repository)
    ? readString(repository, 'nameWithOwner')
    : null;
  if (prNumber === null || repositoryFullName === null) return null;
  const nodes = comments['nodes'];
  const first: unknown = Array.isArray(nodes) ? nodes[0] : undefined;
  let authoredByApp = false;
  if (isRecord(first)) {
    const viewerDidAuthor = first['viewerDidAuthor'];
    if (typeof viewerDidAuthor === 'boolean') {
      authoredByApp = viewerDidAuthor;
    } else {
      const author = first['author'];
      authoredByApp =
        isRecord(author) &&
        readString(author, '__typename') === 'Bot' &&
        isAppBotLogin(readString(author, 'login'));
    }
  }
  return { prNumber, repositoryFullName, authoredByApp };
}

/** Resolve a review thread. */
export async function resolveReviewThread(
  installationId: number,
  owner: string,
  repo: string,
  threadId: string,
): Promise<void> {
  const token = await mintReviewWriteToken(installationId, owner, repo);
  const data = await reviewGraphql(
    'review thread resolve',
    token,
    'mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { isResolved } } }',
    { id: threadId },
  );
  const result = data?.['resolveReviewThread'];
  if (!isRecord(result)) {
    throw new GitHubApiError(
      'GitHub review thread resolve returned no thread',
      200,
      false,
      'invalid-response',
    );
  }
}

/**
 * Dismiss one review. A 404 (gone) or 422 (no longer dismissible, for example
 * already dismissed) is thrown with its status; the caller decides.
 */
export async function dismissPullRequestReview(
  installationId: number,
  owner: string,
  repo: string,
  prNumber: number,
  reviewId: string,
  message: string,
): Promise<void> {
  const what = 'pull request review dismissal';
  const token = await mintReviewWriteToken(installationId, owner, repo);
  const response = await reviewWriteFetch(
    what,
    `${repoPath(owner, repo)}/pulls/${prNumber}/reviews/${encodeURIComponent(reviewId)}/dismissals`,
    token,
    { method: 'PUT', body: { message, event: 'DISMISS' } },
  );
  await reviewWriteJson(what, response);
}

/**
 * The PR's current head, state and merge flag, read with the installation
 * read token. Unlike {@link fetchPullRequest}, every failure is a typed
 * GitHubApiError (404 when the App cannot see the PR).
 */
export async function fetchPullRequestHead(
  installationId: number,
  owner: string,
  repo: string,
  prNumber: number,
): Promise<GitHubPullRequestHead> {
  const what = 'pull request head';
  let token: string;
  try {
    token = await mintInstallationToken(installationId);
  } catch (error) {
    throw repositoryReadTokenFailure(error);
  }
  let response: Response;
  try {
    response = await githubFetch(
      `${repoPath(owner, repo)}/pulls/${prNumber}`,
      `token ${token}`,
    );
  } catch (error) {
    throw repositoryReadTransportError(what, error);
  }
  const data = await reviewWriteJson(what, response);
  const head = data['head'];
  const headSha = isRecord(head) ? readString(head, 'sha') : null;
  if (headSha === null) {
    throw new GitHubApiError(
      'GitHub pull request response missing head',
      response.status,
      false,
      'invalid-response',
    );
  }
  return {
    headSha,
    state: readString(data, 'state') === 'closed' ? 'closed' : 'open',
    merged: readBoolean(data, 'merged'),
  };
}

/**
 * Whether one GitHub account can push to a repository (`write` or `admin`;
 * GitHub reports `maintain` as `write`), read with the installation read
 * token. The account is looked up by login, and the answer counts only when
 * GitHub's user id for that login is `accountId`, so a renamed login that
 * another account took never inherits access. Every failure is a typed
 * GitHubApiError; 404 means GitHub has no such user.
 */
export async function fetchRepositoryWriteAccess(
  installationId: number,
  owner: string,
  repo: string,
  account: { id: string; login: string },
): Promise<boolean> {
  const what = 'repository collaborator permission';
  let token: string;
  try {
    token = await mintInstallationToken(installationId);
  } catch (error) {
    throw repositoryReadTokenFailure(error);
  }
  let response: Response;
  try {
    response = await githubFetch(
      `${repoPath(owner, repo)}/collaborators/${encodeURIComponent(account.login)}/permission`,
      `token ${token}`,
    );
  } catch (error) {
    throw repositoryReadTransportError(what, error);
  }
  const data = await reviewWriteJson(what, response);
  const user = data['user'];
  const userId = isRecord(user) ? readNumber(user, 'id') : null;
  if (userId === null || String(userId) !== account.id) return false;
  const permission = readString(data, 'permission');
  return permission === 'admin' || permission === 'write';
}

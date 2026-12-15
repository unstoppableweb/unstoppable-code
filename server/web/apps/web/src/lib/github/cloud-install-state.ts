// ---------------------------------------------------------------------------
// Personal "GitHub for cloud" install state and origin routing (REG-3020).
//
// Pure, database-free primitives for the personal GitHub App install flow:
//   - a signed, single-use install `state` (version 2, kind `personal-cloud`)
//     bound to the user, the connection generation, the completion endpoint,
//     the frontend origin and a safe return path;
//   - its host-only nonce cookie, issued on the completion host;
//   - the return-path policy, layered on the shared `isSafeReturnPath` rule;
//   - Connect-time routing derived on the server (never from a client URL);
//   - the Setup-URL routing decision, made from verified state only, before
//     any session lookup or database write, which bounces only to a completion
//     origin this host trusts (the organization bounce's rule).
//
// The envelope, keyring and ten-minute lifetime are shared with the
// organization flow through `./setup-state`. Persisting the nonce hash and
// generation is the caller's job: the connection service stores `nonceHash` and
// `expiresAt`, so one pending flow exists per user and a newer start replaces
// (invalidates) an older one. Completion must check the cookie nonce and the
// stored hash with `matchesGitHubCloudInstallNonce` and clear the pending row.
//
// Nothing here logs: states, nonces and hashes never reach logs.
// ---------------------------------------------------------------------------

import { createHash, randomBytes } from 'node:crypto';
import {
  allowedClientOrigins,
  LOCAL_BACKEND_API_BASE,
  resolveBackendApiBase,
  switchableBackendApiBase,
} from '@/lib/backend-api/config';
import { resolveTrustedOrigin } from '@/lib/request-origin';
import { isSafeReturnPath } from '@/lib/safe-return-path';
import {
  constantTimeEqual,
  GITHUB_SETUP_STATE_TTL_MS,
  GITHUB_SETUP_STATE_TTL_SECONDS,
  isGitHubSetupStateWithinTtl,
  readSignedGitHubSetupState,
  serializeGitHubSetupNonceCookie,
  signGitHubSetupState,
} from './setup-state';

export const GITHUB_CLOUD_INSTALL_STATE_VERSION = 2;
export const GITHUB_CLOUD_INSTALL_STATE_KIND = 'personal-cloud';

/** Legacy name and per-attempt prefix, distinct from the organization cookie. */
export const GITHUB_CLOUD_INSTALL_STATE_COOKIE =
  'canopy_gh_cloud_install_state';

/** How far a state's `createdAt` may run ahead of this host's clock. */
export const GITHUB_CLOUD_INSTALL_MAX_FUTURE_SKEW_MS = 30 * 1000;

export const GITHUB_CLOUD_RETURN_TO_MAX_LENGTH = 512;
export const GITHUB_CLOUD_DEFAULT_RETURN_TO = '/account/git';

/** The Setup-URL route as mounted inside the pod and on same-origin hosts. */
export const GITHUB_CLOUD_SETUP_SAME_ORIGIN_PATH =
  '/api/integrations/github/setup';

/** One-hop guard parameter, shared with the organization bounce. */
const BOUNCED_PARAM = 'bounced';

const SETUP_ROUTE_SUFFIX = '/integrations/github/setup';
// `/account/integrations` held GitHub before Git had its own page; an
// install started there still returns there, and that page forwards it.
const RETURN_TO_ROOTS = ['/account/git', '/account/integrations', '/chat'];
const RETURN_TO_PARSE_BASE = 'https://return-to.invalid';
const NONCE_BYTES = 32;
const NONCE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const COMPLETION_PATH_MAX_LENGTH = 256;
/** Path segments without dot segments, dotfiles or encodings. */
const COMPLETION_PATH_PATTERN =
  /^(?:\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)*\/integrations\/github\/setup$/;
/** Path segments without dot segments, dotfiles or encodings. */
const COMPLETION_PATH_PREFIX_PATTERN =
  /^(?:\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)*$/;
/** Postgres INTEGER, the column type of user ids and connection generations. */
const INT4_MAX = 2_147_483_647;
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
/** Encoded slash, backslash or control, which could re-split a path later. */
const ENCODED_UNSAFE_PATH = /%(?:2f|5c|[01][0-9a-f]|7f)/i;
const CREDENTIAL_PARAM_NAMES = new Set([
  'auth',
  'authorization',
  'bounced',
  'code',
  'installation_id',
  'jwt',
  'key',
  'nonce',
  'otp',
  'setup_action',
  'sig',
  'state',
]);
const CREDENTIAL_PARAM_PATTERN =
  /token|secret|passw|credential|session|signature|api[-_]?key/i;
/** GitHub tokens and JWT-shaped values. */
const CREDENTIAL_VALUE_PATTERN =
  /^(?:gh[pousr]_|github_pat_)|^eyJ[\w-]*\.[\w-]+\./i;

export interface GitHubCloudInstallState {
  version: 2;
  kind: 'personal-cloud';
  userId: number;
  generation: number;
  nonce: string;
  createdAt: string;
  completionOrigin: string;
  completionPath: string;
  frontendOrigin: string;
  returnTo: string;
}

/** What the caller supplies; the signer adds version, kind, nonce and time. */
export type GitHubCloudInstallStateInput = Omit<
  GitHubCloudInstallState,
  'version' | 'kind' | 'nonce' | 'createdAt'
>;

export interface IssuedGitHubCloudInstallState {
  /** Signed state for the GitHub installation URL's `state` parameter. */
  state: string;
  /** SHA-256 hex of the nonce, to persist with the connection generation. */
  nonceHash: string;
  /** Ready-to-set `Set-Cookie` value carrying the nonce on the completion host. */
  cookie: string;
  /** When the state and the pending flow expire. */
  expiresAt: Date;
}

export type GitHubCloudInstallStateErrorCode =
  | 'invalid-input'
  | 'signing-secret-missing';

/** Thrown only by `createGitHubCloudInstallState`; carries no input values. */
export class GitHubCloudInstallStateError extends Error {
  readonly code: GitHubCloudInstallStateErrorCode;

  constructor(code: GitHubCloudInstallStateErrorCode) {
    super(
      code === 'invalid-input'
        ? 'GitHub cloud install state input is invalid'
        : 'Server is not configured to sign GitHub install state',
    );
    this.name = 'GitHubCloudInstallStateError';
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Field validation
// ---------------------------------------------------------------------------

function isInt4(value: unknown, minimum: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= minimum &&
    value <= INT4_MAX
  );
}

/**
 * A canonical origin (`scheme://host[:port]`, nothing else) over HTTPS, or over
 * HTTP for a loopback host only. Everything else returns `null`.
 */
function canonicalOrigin(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.origin !== value) {
    return null;
  }
  if (url.protocol === 'https:') {
    return url.origin;
  }
  return url.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(url.hostname)
    ? url.origin
    : null;
}

function isCompletionPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= COMPLETION_PATH_MAX_LENGTH &&
    COMPLETION_PATH_PATTERN.test(value)
  );
}

function isCanonicalCreatedAt(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

const STATE_KEYS: ReadonlySet<string> = new Set([
  'version',
  'kind',
  'userId',
  'generation',
  'nonce',
  'createdAt',
  'completionOrigin',
  'completionPath',
  'frontendOrigin',
  'returnTo',
]);

function hasOnlyStateKeys(value: object): boolean {
  return Object.keys(value).every((key) => STATE_KEYS.has(key));
}

/** Shape check, excluding time. */
function isWellFormedState(value: unknown): value is GitHubCloudInstallState {
  return (
    typeof value === 'object' &&
    value !== null &&
    hasOnlyStateKeys(value) &&
    'version' in value &&
    value.version === GITHUB_CLOUD_INSTALL_STATE_VERSION &&
    'kind' in value &&
    value.kind === GITHUB_CLOUD_INSTALL_STATE_KIND &&
    'userId' in value &&
    isInt4(value.userId, 1) &&
    'generation' in value &&
    isInt4(value.generation, 0) &&
    'nonce' in value &&
    typeof value.nonce === 'string' &&
    NONCE_PATTERN.test(value.nonce) &&
    'createdAt' in value &&
    isCanonicalCreatedAt(value.createdAt) &&
    'completionOrigin' in value &&
    canonicalOrigin(value.completionOrigin) !== null &&
    'completionPath' in value &&
    isCompletionPath(value.completionPath) &&
    'frontendOrigin' in value &&
    canonicalOrigin(value.frontendOrigin) !== null &&
    'returnTo' in value &&
    typeof value.returnTo === 'string' &&
    safeGitHubCloudReturnTo(value.returnTo) === value.returnTo
  );
}

/**
 * Personal states add a future clock-skew bound to the shared (organization)
 * lifetime check, which deliberately has none.
 */
function isFresh(createdAt: string, nowMs: number): boolean {
  return (
    isGitHubSetupStateWithinTtl(createdAt, nowMs) &&
    Date.parse(createdAt) - nowMs <= GITHUB_CLOUD_INSTALL_MAX_FUTURE_SKEW_MS
  );
}

type InspectedState =
  /** No verifiable signature: nothing in it may be trusted, not even its kind. */
  | { kind: 'unverified' }
  /** Verified, but some other flow's state (the organization flow's). */
  | { kind: 'other-flow' }
  /** Verified personal-flow state that is malformed, expired or from the future. */
  | { kind: 'invalid' }
  | { kind: 'valid'; state: GitHubCloudInstallState };

function inspectState(state: string, nowMs: number): InspectedState {
  const signed = readSignedGitHubSetupState(state);
  if (!signed) {
    return { kind: 'unverified' };
  }
  const { payload } = signed;
  if (
    typeof payload !== 'object' ||
    payload === null ||
    !('kind' in payload) ||
    payload.kind !== GITHUB_CLOUD_INSTALL_STATE_KIND
  ) {
    return { kind: 'other-flow' };
  }
  if (!isWellFormedState(payload) || !isFresh(payload.createdAt, nowMs)) {
    return { kind: 'invalid' };
  }
  return { kind: 'valid', state: payload };
}

// ---------------------------------------------------------------------------
// Return path
// ---------------------------------------------------------------------------

function isCredentialParam(name: string, value: string): boolean {
  return (
    CREDENTIAL_PARAM_NAMES.has(name.toLowerCase()) ||
    CREDENTIAL_PARAM_PATTERN.test(name) ||
    CREDENTIAL_VALUE_PATTERN.test(value)
  );
}

/**
 * The normalized in-app path to return to after the install, or
 * {@link GITHUB_CLOUD_DEFAULT_RETURN_TO}.
 *
 * The value must first pass the codebase's one same-origin return-path rule,
 * {@link isSafeReturnPath} (single leading `/`, no backslash or control
 * characters, same origin before and after normalization). On top of it this
 * flow adds its own layers: at most 512 characters before and after
 * normalization, only the `/account/git`, `/account/integrations` and `/chat`
 * subtrees, no encoded slash, backslash or control character in the path,
 * credential and setup-flow query parameters dropped (other parameters kept)
 * and the fragment dropped. The result is normalized, unlike `safeReturnPath`.
 */
export function safeGitHubCloudReturnTo(value: unknown): string {
  if (
    !isSafeReturnPath(value) ||
    value.length > GITHUB_CLOUD_RETURN_TO_MAX_LENGTH
  ) {
    return GITHUB_CLOUD_DEFAULT_RETURN_TO;
  }
  const url = new URL(value, RETURN_TO_PARSE_BASE);
  const path = url.pathname;
  const underAllowedRoot = RETURN_TO_ROOTS.some(
    (root) => path === root || path.startsWith(`${root}/`),
  );
  if (!underAllowedRoot || ENCODED_UNSAFE_PATH.test(path)) {
    return GITHUB_CLOUD_DEFAULT_RETURN_TO;
  }
  const kept = new URLSearchParams();
  for (const [name, paramValue] of url.searchParams) {
    if (!isCredentialParam(name, paramValue)) {
      kept.append(name, paramValue);
    }
  }
  const query = kept.toString();
  const normalized = query ? `${path}?${query}` : path;
  return normalized.length <= GITHUB_CLOUD_RETURN_TO_MAX_LENGTH &&
    isSafeReturnPath(normalized)
    ? normalized
    : GITHUB_CLOUD_DEFAULT_RETURN_TO;
}

// ---------------------------------------------------------------------------
// Nonce and cookie
// ---------------------------------------------------------------------------

/** SHA-256 hex of a nonce: the only form of it that is persisted. */
export function hashGitHubCloudInstallNonce(nonce: string): string {
  return createHash('sha256').update(nonce, 'utf8').digest('hex');
}

/**
 * Whether the browser's nonce cookie and the persisted pending-flow hash both
 * match the verified state's nonce. Both comparisons are constant-time.
 */
export function matchesGitHubCloudInstallNonce(
  state: GitHubCloudInstallState,
  cookieNonce: string | null | undefined,
  storedNonceHash: string | null | undefined,
): boolean {
  if (!cookieNonce || !storedNonceHash) {
    return false;
  }
  const cookieMatches = constantTimeEqual(cookieNonce, state.nonce);
  const hashMatches = constantTimeEqual(
    hashGitHubCloudInstallNonce(state.nonce),
    storedNonceHash,
  );
  return cookieMatches && hashMatches;
}

function isHttpsOrigin(origin: string): boolean {
  try {
    return new URL(origin).protocol === 'https:';
  } catch {
    return false;
  }
}

/** Each signed attempt has its own name, so delayed responses cannot collide. */
export function gitHubCloudInstallCookieName(nonce: string): string {
  if (!NONCE_PATTERN.test(nonce)) {
    throw new GitHubCloudInstallStateError('invalid-input');
  }
  return `${GITHUB_CLOUD_INSTALL_STATE_COOKIE}_${hashGitHubCloudInstallNonce(nonce)}`;
}

/**
 * The attempt's nonce cookie, issued by the completion host for that host only: no
 * `Domain`, `Path=/`, `HttpOnly`, `SameSite=Lax`, ten minutes, `Secure` when the
 * completion origin is HTTPS.
 */
export function buildGitHubCloudInstallCookie(
  nonce: string,
  completionOrigin: string,
): string {
  return serializeGitHubSetupNonceCookie({
    name: gitHubCloudInstallCookieName(nonce),
    value: nonce,
    maxAgeSeconds: GITHUB_SETUP_STATE_TTL_SECONDS,
    secure: isHttpsOrigin(completionOrigin),
  });
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/**
 * Sign a new personal install state. The return path is normalized with
 * {@link safeGitHubCloudReturnTo}; every other field must already be valid, or
 * this throws {@link GitHubCloudInstallStateError} `invalid-input`. Without a
 * signing secret it throws `signing-secret-missing`.
 */
export function createGitHubCloudInstallState(
  input: GitHubCloudInstallStateInput,
  now: Date = new Date(),
): IssuedGitHubCloudInstallState {
  const nonce = randomBytes(NONCE_BYTES).toString('base64url');
  const payload: GitHubCloudInstallState = {
    version: GITHUB_CLOUD_INSTALL_STATE_VERSION,
    kind: GITHUB_CLOUD_INSTALL_STATE_KIND,
    userId: input.userId,
    generation: input.generation,
    nonce,
    createdAt: now.toISOString(),
    completionOrigin: input.completionOrigin,
    completionPath: input.completionPath,
    frontendOrigin: input.frontendOrigin,
    returnTo: safeGitHubCloudReturnTo(input.returnTo),
  };
  if (!isWellFormedState(payload)) {
    throw new GitHubCloudInstallStateError('invalid-input');
  }
  const state = signGitHubSetupState(payload);
  if (state === null) {
    throw new GitHubCloudInstallStateError('signing-secret-missing');
  }
  return {
    state,
    nonceHash: hashGitHubCloudInstallNonce(nonce),
    cookie: buildGitHubCloudInstallCookie(nonce, payload.completionOrigin),
    expiresAt: new Date(now.getTime() + GITHUB_SETUP_STATE_TTL_MS),
  };
}

/**
 * The verified personal install state, or `null` when the signature does not
 * verify under the keyring, the payload is not a well-formed version-2
 * `personal-cloud` state, it is older than ten minutes, or its `createdAt` is
 * more than 30 seconds ahead of `now`.
 */
export function readGitHubCloudInstallState(
  state: string,
  now: Date = new Date(),
): GitHubCloudInstallState | null {
  const inspected = inspectState(state, now.getTime());
  return inspected.kind === 'valid' ? inspected.state : null;
}

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

/** Request facts the routes read. */
export interface GitHubCloudRequestFacts {
  /**
   * Resolved public origin (`(await getRequestOrigin()).origin`). It is always a
   * syntactically valid http(s) origin, but its host is checked against the
   * brand, `BETTER_AUTH_URL` and loopback trust list only where unknown hosts
   * are not allowed (production without
   * `CANOPY_WEB_ALLOW_UNKNOWN_HOST_DEFAULT=true`); elsewhere the request's
   * Host header is reflected. Treat it as this request's own origin, not as
   * proof that the host is trusted.
   */
  requestOrigin: string;
  /** Raw forwarded host authority (`getRawRequestHostFromHeaders`). */
  requestHost: string | null;
  /**
   * The request verifiably arrived through the API gateway
   * (`checkBackendApiGatewayIngress`: gateway Host allowlist plus the exact
   * prefix forwarded host). Absent means brand ingress.
   */
  gatewayIngress?: boolean;
}

export interface GitHubCloudSetupEndpoint {
  origin: string;
  path: string;
}

interface BackendEndpoint extends GitHubCloudSetupEndpoint {
  hostname: string;
}

/**
 * The split deployment's backend base for this request, or `undefined` when
 * not split. The env switch splits every request. Without it, a request that
 * arrived through the gateway is split too: the rollout flag already pointed
 * its browser at the prefix, and the host-only nonce cookie lands there. This
 * is the selection `authForRequest()` in `lib/auth.ts` makes.
 */
function splitBackendBase(gatewayIngress: boolean): string | undefined {
  const active = resolveBackendApiBase();
  if (active !== LOCAL_BACKEND_API_BASE) {
    return active;
  }
  return gatewayIngress ? switchableBackendApiBase() : undefined;
}

/**
 * The split deployment's public endpoint for the route at `routeSuffix` after
 * the backend API base (the Setup route by default), or `null` when not split.
 */
function splitBackendEndpoint(
  facts: Pick<GitHubCloudRequestFacts, 'gatewayIngress'>,
  routeSuffix: string = SETUP_ROUTE_SUFFIX,
): BackendEndpoint | null {
  const base = splitBackendBase(facts.gatewayIngress === true);
  if (base === undefined) {
    return null;
  }
  const url = new URL(base);
  return {
    origin: url.origin,
    path: `${url.pathname.replace(/\/+$/, '')}${routeSuffix}`,
    hostname: url.hostname,
  };
}

function hostnameOf(host: string | null): string | null {
  if (!host) {
    return null;
  }
  try {
    return new URL(`https://${host}`).hostname;
  } catch {
    return null;
  }
}

function isOnBackendHost(
  backend: BackendEndpoint,
  requestHost: string | null,
): boolean {
  return hostnameOf(requestHost) === backend.hostname;
}

/**
 * The public Setup endpoint this request reached, derived from server config
 * rather than the request path: the gateway rewrites a split deployment's
 * public prefix (`/agent/...`) to `/api/...` before the route sees it. On the
 * configured backend host it is the backend prefix; on any other host it is
 * `/api/integrations/github/setup` on the resolved request origin. `null` when
 * the request origin is not one a state could have been signed for.
 */
export function resolveGitHubCloudSetupEndpoint(
  facts: GitHubCloudRequestFacts,
): GitHubCloudSetupEndpoint | null {
  const backend = splitBackendEndpoint(facts);
  if (backend && isOnBackendHost(backend, facts.requestHost)) {
    return { origin: backend.origin, path: backend.path };
  }
  const origin = canonicalOrigin(facts.requestOrigin);
  return origin === null
    ? null
    : { origin, path: GITHUB_CLOUD_SETUP_SAME_ORIGIN_PATH };
}

export interface GitHubCloudInstallRoutingInput extends GitHubCloudRequestFacts {
  /** The browser's `Origin` header. */
  originHeader: string | null;
}

export interface GitHubCloudInstallRouting {
  completionOrigin: string;
  completionPath: string;
  frontendOrigin: string;
}

export type GitHubCloudInstallRoutingRejection =
  /** The resolved request origin cannot be signed (plain HTTP off loopback). */
  | 'request-origin-invalid'
  /** Split deployment, but the browser sent no `Origin` to return to. */
  | 'origin-missing'
  /** `Origin` is not an exact allowed client origin (or is the backend's own). */
  | 'origin-not-allowed'
  /** Split deployment, but the start did not arrive on the backend host. */
  | 'not-completion-host'
  /** The configured backend prefix does not yield a valid Setup path. */
  | 'completion-endpoint-invalid';

export type GitHubCloudInstallRoutingResult =
  | { ok: true; routing: GitHubCloudInstallRouting }
  | { ok: false; reason: GitHubCloudInstallRoutingRejection };

/**
 * Where a Connect started by this request completes and returns to, derived on
 * the server; a client never supplies a callback URL.
 *
 * - Same-origin deployment: completion and return on the resolved request
 *   origin, at `/api/integrations/github/setup`. A browser `Origin`, when sent,
 *   must be that same origin.
 * - Split deployment (the env switch, or a request through the gateway):
 *   completion on the configured backend origin under its
 *   public prefix (for example `/agent/integrations/github/setup`), so the start
 *   must arrive on the backend host for the host-only nonce cookie to land
 *   there. The frontend is the browser `Origin`, which must exactly match an
 *   allowed client origin and differ from the backend origin; without one the
 *   start is rejected rather than guessing a frontend.
 */
export function resolveGitHubCloudInstallRouting(
  input: GitHubCloudInstallRoutingInput,
): GitHubCloudInstallRoutingResult {
  return resolveSplitCompletionRouting(input, {
    sameOriginPath: GITHUB_CLOUD_SETUP_SAME_ORIGIN_PATH,
    routeSuffix: SETUP_ROUTE_SUFFIX,
    isCompletionPath,
  });
}

/** A browser-started flow's completion route, as the routing decision needs it. */
export interface SplitCompletionRoute {
  /** The route as mounted inside the pod and on same-origin hosts (`/api/...`). */
  sameOriginPath: string;
  /** The route after the backend API base (`/integrations/github/setup`). */
  routeSuffix: string;
  /** Extra check on the split completion path; path segments are always checked. */
  isCompletionPath?: (path: string) => boolean;
}

/**
 * The origin and host decision of {@link resolveGitHubCloudInstallRouting} for
 * any browser-started flow that completes on a top-level redirect back from a
 * provider (GitHub for cloud's Setup URL, Sign in with Slack's callback,
 * CAN-7606): the completion origin and path, and the frontend to return to,
 * derived from server configuration plus the raw `Host` and browser `Origin`.
 */
export function resolveSplitCompletionRouting(
  input: GitHubCloudInstallRoutingInput,
  route: SplitCompletionRoute,
): GitHubCloudInstallRoutingResult {
  const backend = splitBackendEndpoint(input, route.routeSuffix);
  if (backend === null) {
    const origin = canonicalOrigin(input.requestOrigin);
    if (origin === null) {
      return { ok: false, reason: 'request-origin-invalid' };
    }
    if (input.originHeader && input.originHeader !== origin) {
      return { ok: false, reason: 'origin-not-allowed' };
    }
    return {
      ok: true,
      routing: {
        completionOrigin: origin,
        completionPath: route.sameOriginPath,
        frontendOrigin: origin,
      },
    };
  }

  if (!isOnBackendHost(backend, input.requestHost)) {
    return { ok: false, reason: 'not-completion-host' };
  }
  const pathAllowed = route.isCompletionPath ?? isSafeCompletionPath;
  if (
    backend.path.length > COMPLETION_PATH_MAX_LENGTH ||
    !COMPLETION_PATH_PREFIX_PATTERN.test(backend.path) ||
    !pathAllowed(backend.path)
  ) {
    return { ok: false, reason: 'completion-endpoint-invalid' };
  }
  if (!input.originHeader) {
    return { ok: false, reason: 'origin-missing' };
  }
  const frontendOrigin = input.originHeader;
  if (
    !allowedClientOrigins().includes(frontendOrigin) ||
    frontendOrigin === backend.origin ||
    canonicalOrigin(frontendOrigin) === null
  ) {
    return { ok: false, reason: 'origin-not-allowed' };
  }
  return {
    ok: true,
    routing: {
      completionOrigin: backend.origin,
      completionPath: backend.path,
      frontendOrigin,
    },
  };
}

function isSafeCompletionPath(path: string): boolean {
  return COMPLETION_PATH_PREFIX_PATTERN.test(path);
}

/**
 * Whether this host may redirect a visitor to a signed completion origin:
 * the organization bounce's `resolveTrustedOrigin()` rule, plus this
 * deployment's own configured backend prefix origin (never a brand host, so not
 * covered by it). The prefix comes from configuration alone, never from the
 * request, and counts while the env switch or the gateway rollout can route a
 * Connect there.
 */
function isTrustedBounceOrigin(origin: string): boolean {
  const backendBase = switchableBackendApiBase();
  return (
    resolveTrustedOrigin(origin) === origin ||
    (backendBase !== undefined && new URL(backendBase).origin === origin)
  );
}

export interface GitHubCloudSetupRoutingInput extends GitHubCloudRequestFacts {
  /** GitHub's `state` query parameter. */
  state: string | null;
  installationId: string | null;
  setupAction: string | null;
  /** The request already carries the one-hop guard (`bounced=1`). */
  bounced: boolean;
}

export type GitHubCloudSetupRoutingDecision =
  /** No verified personal state: the organization branch handles it unchanged. */
  | { action: 'not-personal' }
  /** This host is the signed completion endpoint: complete the install here. */
  | { action: 'complete'; state: GitHubCloudInstallState }
  /** Forward GitHub's parameters to the signed completion endpoint, once. */
  | { action: 'bounce'; location: string }
  | {
      action: 'reject';
      reason: 'invalid-state' | 'second-hop' | 'untrusted-completion-origin';
    };

/**
 * Route a Setup-URL request carrying a personal state. Run it before any
 * session lookup or database write.
 *
 * Only a state whose signature verifies under the keyring is considered;
 * unsigned or tampered input is `not-personal` and never chooses a host. A
 * verified personal state completes here when its signed completion origin and
 * path equal this request's server-derived public endpoint
 * ({@link resolveGitHubCloudSetupEndpoint}). Otherwise a request already
 * bounced is rejected instead of hopping again, and the state bounces once
 * (with `bounced=1`) to its signed endpoint only when this host trusts the
 * signed completion origin, as the organization bounce does: it passes
 * `resolveTrustedOrigin()` (a brand host, `BETTER_AUTH_URL` or loopback, under
 * the same unknown-host policy) or it is this deployment's configured backend
 * prefix origin. Any other signed origin is rejected without a redirect: an
 * environment sharing the keyring may have signed a Host-reflected origin.
 */
export function decideGitHubCloudSetupRouting(
  input: GitHubCloudSetupRoutingInput,
  now: Date = new Date(),
): GitHubCloudSetupRoutingDecision {
  if (!input.state) {
    return { action: 'not-personal' };
  }
  const inspected = inspectState(input.state, now.getTime());
  if (inspected.kind === 'unverified' || inspected.kind === 'other-flow') {
    return { action: 'not-personal' };
  }
  if (inspected.kind === 'invalid') {
    return { action: 'reject', reason: 'invalid-state' };
  }
  const { state } = inspected;
  const here = resolveGitHubCloudSetupEndpoint(input);
  if (
    here !== null &&
    here.origin === state.completionOrigin &&
    here.path === state.completionPath
  ) {
    return { action: 'complete', state };
  }
  if (input.bounced) {
    return { action: 'reject', reason: 'second-hop' };
  }
  if (!isTrustedBounceOrigin(state.completionOrigin)) {
    return { action: 'reject', reason: 'untrusted-completion-origin' };
  }
  const location = new URL(state.completionPath, state.completionOrigin);
  if (input.installationId) {
    location.searchParams.set('installation_id', input.installationId);
  }
  if (input.setupAction) {
    location.searchParams.set('setup_action', input.setupAction);
  }
  location.searchParams.set('state', input.state);
  location.searchParams.set(BOUNCED_PARAM, '1');
  return { action: 'bounce', location: location.toString() };
}

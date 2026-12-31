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

export const GITHUB_CLOUD_INSTALL_STATE_COOKIE =
  'canopy_gh_cloud_install_state';

export const GITHUB_CLOUD_INSTALL_MAX_FUTURE_SKEW_MS = 30 * 1000;

export const GITHUB_CLOUD_RETURN_TO_MAX_LENGTH = 512;
export const GITHUB_CLOUD_DEFAULT_RETURN_TO = '/account/git';

export const GITHUB_CLOUD_SETUP_SAME_ORIGIN_PATH =
  '/api/integrations/github/setup';

const BOUNCED_PARAM = 'bounced';

const SETUP_ROUTE_SUFFIX = '/integrations/github/setup';
const RETURN_TO_ROOTS = ['/account/git', '/account/integrations', '/chat'];
const RETURN_TO_PARSE_BASE = 'https://return-to.invalid';
const NONCE_BYTES = 32;
const NONCE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const COMPLETION_PATH_MAX_LENGTH = 256;
const COMPLETION_PATH_PATTERN =
  /^(?:\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)*\/integrations\/github\/setup$/;
const COMPLETION_PATH_PREFIX_PATTERN =
  /^(?:\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)*$/;
const INT4_MAX = 2_147_483_647;
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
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

export type GitHubCloudInstallStateInput = Omit<
  GitHubCloudInstallState,
  'version' | 'kind' | 'nonce' | 'createdAt'
>;

export interface IssuedGitHubCloudInstallState {
  state: string;
  nonceHash: string;
  cookie: string;
  expiresAt: Date;
}

export type GitHubCloudInstallStateErrorCode =
  | 'invalid-input'
  | 'signing-secret-missing';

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

function isInt4(value: unknown, minimum: number): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= minimum &&
    value <= INT4_MAX
  );
}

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

function isFresh(createdAt: string, nowMs: number): boolean {
  return (
    isGitHubSetupStateWithinTtl(createdAt, nowMs) &&
    Date.parse(createdAt) - nowMs <= GITHUB_CLOUD_INSTALL_MAX_FUTURE_SKEW_MS
  );
}

type InspectedState =
  | { kind: 'unverified' }
  | { kind: 'other-flow' }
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

function isCredentialParam(name: string, value: string): boolean {
  return (
    CREDENTIAL_PARAM_NAMES.has(name.toLowerCase()) ||
    CREDENTIAL_PARAM_PATTERN.test(name) ||
    CREDENTIAL_VALUE_PATTERN.test(value)
  );
}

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

export function hashGitHubCloudInstallNonce(nonce: string): string {
  return createHash('sha256').update(nonce, 'utf8').digest('hex');
}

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

export function gitHubCloudInstallCookieName(nonce: string): string {
  if (!NONCE_PATTERN.test(nonce)) {
    throw new GitHubCloudInstallStateError('invalid-input');
  }
  return `${GITHUB_CLOUD_INSTALL_STATE_COOKIE}_${hashGitHubCloudInstallNonce(nonce)}`;
}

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

export function readGitHubCloudInstallState(
  state: string,
  now: Date = new Date(),
): GitHubCloudInstallState | null {
  const inspected = inspectState(state, now.getTime());
  return inspected.kind === 'valid' ? inspected.state : null;
}

export interface GitHubCloudRequestFacts {
  requestOrigin: string;
  requestHost: string | null;
  gatewayIngress?: boolean;
}

export interface GitHubCloudSetupEndpoint {
  origin: string;
  path: string;
}

interface BackendEndpoint extends GitHubCloudSetupEndpoint {
  hostname: string;
}

function splitBackendBase(gatewayIngress: boolean): string | undefined {
  const active = resolveBackendApiBase();
  if (active !== LOCAL_BACKEND_API_BASE) {
    return active;
  }
  return gatewayIngress ? switchableBackendApiBase() : undefined;
}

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
  originHeader: string | null;
}

export interface GitHubCloudInstallRouting {
  completionOrigin: string;
  completionPath: string;
  frontendOrigin: string;
}

export type GitHubCloudInstallRoutingRejection =
  | 'request-origin-invalid'
  | 'origin-missing'
  | 'origin-not-allowed'
  | 'not-completion-host'
  | 'completion-endpoint-invalid';

export type GitHubCloudInstallRoutingResult =
  | { ok: true; routing: GitHubCloudInstallRouting }
  | { ok: false; reason: GitHubCloudInstallRoutingRejection };

export function resolveGitHubCloudInstallRouting(
  input: GitHubCloudInstallRoutingInput,
): GitHubCloudInstallRoutingResult {
  return resolveSplitCompletionRouting(input, {
    sameOriginPath: GITHUB_CLOUD_SETUP_SAME_ORIGIN_PATH,
    routeSuffix: SETUP_ROUTE_SUFFIX,
    isCompletionPath,
  });
}

export interface SplitCompletionRoute {
  sameOriginPath: string;
  routeSuffix: string;
  isCompletionPath?: (path: string) => boolean;
}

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

function isTrustedBounceOrigin(origin: string): boolean {
  const backendBase = switchableBackendApiBase();
  return (
    resolveTrustedOrigin(origin) === origin ||
    (backendBase !== undefined && new URL(backendBase).origin === origin)
  );
}

export interface GitHubCloudSetupRoutingInput extends GitHubCloudRequestFacts {
  state: string | null;
  installationId: string | null;
  setupAction: string | null;
  bounced: boolean;
}

export type GitHubCloudSetupRoutingDecision =
  | { action: 'not-personal' }
  | { action: 'complete'; state: GitHubCloudInstallState }
  | { action: 'bounce'; location: string }
  | {
      action: 'reject';
      reason: 'invalid-state' | 'second-hop' | 'untrusted-completion-origin';
    };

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

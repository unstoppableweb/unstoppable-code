import 'server-only';

import { safeErrorMeta } from '@canopy/backend-logging';
import {
  isDesktopSignInProviderId,
  type DesktopSignInErrorCode,
  type DesktopSignInProviderId,
} from '@canopy/protocol/canopy-server/desktop-sign-in';
import {
  getFreshSessionUser,
  hasSatisfiedTwoFactorGate,
} from '@/lib/account/auth-gate-service';
import { authForRequest } from '@/lib/auth';
import { resolveTrustedClientIp } from '@/lib/client-ip';
import { validateLoopbackRedirectUri } from '@/lib/desktop-loopback-redirect';
import { recordDesktopOAuthRequestDiagnostic } from '@/lib/desktop-oauth-diagnostics';
import { issueDesktopOAuthCode } from '@/lib/desktop-oauth-service';
import { consumeGuestLinkTicket } from '@/lib/guest-auth-service';
import { prisma } from '@/lib/prisma';
import { getRequestOriginFromHeaders } from '@/lib/request-origin';
import { readCookieValue } from '@/lib/two-factor-session';
import { buildCleanAuthHeaders } from '@/lib/mobile/oauth-service';
import {
  decryptFlowCredential,
  encryptFlowCredential,
  flowSecretMatches,
  generateFlowSecret,
  hashFlowSecret,
  PKCE_CHALLENGE_PATTERN,
  verifierMatchesChallenge,
} from './flow-secrets';
import { consumeDesktopAuthRateLimit } from './rate-limit';
import { isDesktopSignInProviderOffered } from './sign-in-options';
import { oauthStateVerificationIdentifier } from '@/lib/oauth-state-identifier';

export const DESKTOP_AUTH_FLOW_TTL_MS = 10 * 60 * 1000;
export const DESKTOP_AUTH_TWO_FACTOR_TTL_MS = 5 * 60 * 1000;

export const DESKTOP_AUTH_FLOWS_PATH = '/api/v1/desktop-auth/flows';
const NONCE_COOKIE_PREFIX = 'desktop_auth_nonce';
const SESSION_FRESHNESS_SKEW_MS = 30_000;

const MAX_STATE_LENGTH = 512;
const MAX_CLIENT_NAME_LENGTH = 256;

export class DesktopAuthFlowError extends Error {
  constructor(
    public readonly status: 400 | 404 | 429,
    public readonly code: DesktopSignInErrorCode | 'invalid_request',
  ) {
    super(code);
    this.name = 'DesktopAuthFlowError';
  }
}

type FlowOutcome =
  | 'created'
  | 'started'
  | 'completed'
  | 'two_factor_required'
  | 'cancelled'
  | 'start_rejected'
  | 'nonce_missing'
  | 'nonce_mismatch'
  | 'flow_expired'
  | 'flow_not_found'
  | 'flow_used'
  | 'no_session'
  | 'session_not_fresh'
  | 'session_not_bound'
  | 'session_user_mismatch'
  | 'provider_mismatch'
  | 'account_pending'
  | 'account_inactive'
  | 'anonymous_session'
  | 'completion_race'
  | 'provider_error';

function recordFlowOutcome(
  outcome: FlowOutcome,
  meta: {
    provider?: string | null;
    flowCreatedAt?: Date | null;
    providerError?: string;
  } = {},
): void {
  const routine =
    outcome === 'created' ||
    outcome === 'started' ||
    outcome === 'completed' ||
    outcome === 'two_factor_required' ||
    outcome === 'cancelled' ||
    (outcome === 'provider_error' && meta.providerError === 'access_denied');
  recordDesktopOAuthRequestDiagnostic(
    routine ? 'info' : 'warn',
    'desktop_auth_flow.outcome',
    {
      outcome,
      ...(meta.provider && isDesktopSignInProviderId(meta.provider)
        ? { provider: meta.provider }
        : {}),
      ...(meta.flowCreatedAt instanceof Date
        ? { browserLegMs: Date.now() - meta.flowCreatedAt.getTime() }
        : {}),
      ...(meta.providerError ? { providerError: meta.providerError } : {}),
    },
  );
}

function normalizeOptional(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLength) : null;
}

function requireString(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') {
    throw new DesktopAuthFlowError(400, 'invalid_request');
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) {
    throw new DesktopAuthFlowError(400, 'invalid_request');
  }
  return trimmed;
}

const REAP_INTERVAL_MS = 60 * 1000;
let lastReapAt = 0;

async function reapExpiredFlows(): Promise<void> {
  const now = Date.now();
  if (now - lastReapAt < REAP_INTERVAL_MS) return;
  lastReapAt = now;
  try {
    await prisma.desktopAuthFlow.deleteMany({
      where: { expiresAt: { lt: new Date() } },
    });
  } catch {}
}

export interface CreateDesktopAuthFlowInput {
  provider: unknown;
  state: unknown;
  codeChallenge: unknown;
  codeChallengeMethod: unknown;
  redirectUri: unknown;
  clientName: unknown;
  clientDeviceId?: unknown;
  clientVersion?: unknown;
  clientHostname?: unknown;
  guestLinkTicket?: unknown;
}

export interface CreatedDesktopAuthFlow {
  startUrl: string;
  flowId: string;
  expiresAt: string;
}

export async function createDesktopAuthFlow(
  request: Request,
  input: CreateDesktopAuthFlowInput,
): Promise<CreatedDesktopAuthFlow> {
  if (consumeDesktopAuthRateLimit(request).limited) {
    throw new DesktopAuthFlowError(429, 'rate_limited');
  }
  if (!isDesktopSignInProviderId(input.provider)) {
    throw new DesktopAuthFlowError(400, 'invalid_request');
  }
  const provider: DesktopSignInProviderId = input.provider;
  if (!(await isDesktopSignInProviderOffered(request, provider))) {
    throw new DesktopAuthFlowError(400, 'provider_unavailable');
  }
  const state = requireString(input.state, MAX_STATE_LENGTH);
  if (
    input.codeChallengeMethod !== 'S256' ||
    typeof input.codeChallenge !== 'string' ||
    !PKCE_CHALLENGE_PATTERN.test(input.codeChallenge)
  ) {
    throw new DesktopAuthFlowError(400, 'invalid_request');
  }
  const codeChallenge = input.codeChallenge;
  if (
    typeof input.redirectUri !== 'string' ||
    !validateLoopbackRedirectUri(input.redirectUri)
  ) {
    throw new DesktopAuthFlowError(400, 'invalid_request');
  }
  const redirectUri = input.redirectUri;
  const clientName = requireString(input.clientName, MAX_CLIENT_NAME_LENGTH);
  const guestLinkTicket = normalizeOptional(input.guestLinkTicket, 512);

  void reapExpiredFlows();

  const startCode = generateFlowSecret();
  const expiresAt = new Date(Date.now() + DESKTOP_AUTH_FLOW_TTL_MS);
  const guestTicketRejected = await prisma.$transaction(async (tx) => {
    const guestUserId = guestLinkTicket
      ? await consumeGuestLinkTicket(guestLinkTicket, tx)
      : null;
    await tx.desktopAuthFlow.create({
      data: {
        startCodeHash: hashFlowSecret(startCode),
        provider,
        state: encryptFlowCredential(state),
        codeChallenge,
        redirectUri,
        clientName,
        clientDeviceId: normalizeOptional(input.clientDeviceId, 256),
        clientVersion: normalizeOptional(input.clientVersion, 128),
        clientHostname: normalizeOptional(input.clientHostname, 256),
        createdIp: resolveTrustedClientIp(request),
        userAgent: normalizeOptional(request.headers.get('user-agent'), 512),
        expiresAt,
        guestUserId,
      },
    });
    return Boolean(guestLinkTicket && guestUserId === null);
  });
  if (guestTicketRejected) {
    recordDesktopOAuthRequestDiagnostic(
      'warn',
      'desktop_oauth_guest_link_ticket_rejected',
    );
  }
  recordFlowOutcome('created', { provider });

  const startUrl = new URL(
    `${DESKTOP_AUTH_FLOWS_PATH}/start`,
    getRequestOriginFromHeaders(request),
  );
  startUrl.searchParams.set('flow', startCode);
  return {
    startUrl: startUrl.toString(),
    flowId: startCode,
    expiresAt: expiresAt.toISOString(),
  };
}

export async function cancelDesktopAuthFlow(
  request: Pick<Request, 'headers'>,
  input: {
    flowId?: unknown;
    challenge?: unknown;
    codeVerifier: unknown;
  },
): Promise<void> {
  if (consumeDesktopAuthRateLimit(request).limited) {
    throw new DesktopAuthFlowError(429, 'rate_limited');
  }
  const flowId = typeof input.flowId === 'string' ? input.flowId : '';
  const challenge = typeof input.challenge === 'string' ? input.challenge : '';
  if ((!flowId && !challenge) || typeof input.codeVerifier !== 'string') {
    throw new DesktopAuthFlowError(400, 'invalid_request');
  }
  const flow = await prisma.desktopAuthFlow.findUnique({
    where: flowId
      ? { startCodeHash: hashFlowSecret(flowId) }
      : { challengeCodeHash: hashFlowSecret(challenge) },
  });
  if (
    !flow ||
    !verifierMatchesChallenge(input.codeVerifier, flow.codeChallenge)
  ) {
    return;
  }
  if (flow.cancelledAt || (flow.completedAt && !flow.challengeCodeHash)) {
    return;
  }
  const cancelled = await prisma.desktopAuthFlow.updateMany({
    where: {
      id: flow.id,
      cancelledAt: null,
      OR: [{ completedAt: null }, { challengeCodeHash: { not: null } }],
    },
    data: {
      cancelledAt: new Date(),
      challengeCodeHash: null,
      sessionTokenCiphertext: null,
    },
  });
  if (cancelled.count === 1) {
    recordFlowOutcome('cancelled', { provider: flow.provider });
  }
}

export function desktopAuthNonceCookieName(startCode: string): string {
  return `${NONCE_COOKIE_PREFIX}_${hashFlowSecret(`nonce-cookie:${startCode}`).slice(0, 16)}`;
}

function nonceCookieAttributes(request: Request): string[] {
  const attributes = [
    `Path=${DESKTOP_AUTH_FLOWS_PATH}`,
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (getRequestOriginFromHeaders(request).protocol === 'https:') {
    attributes.push('Secure');
  }
  return attributes;
}

function buildNonceCookie(
  request: Request,
  startCode: string,
  nonce: string,
): string {
  return [
    `${desktopAuthNonceCookieName(startCode)}=${nonce}`,
    ...nonceCookieAttributes(request),
    `Max-Age=${Math.floor(DESKTOP_AUTH_FLOW_TTL_MS / 1000)}`,
  ].join('; ');
}

function clearNonceCookie(request: Request, startCode: string): string {
  return [
    `${desktopAuthNonceCookieName(startCode)}=`,
    ...nonceCookieAttributes(request),
    'Max-Age=0',
  ].join('; ');
}

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
};

function unboundPage(title: string, body: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title}</title><style>body{font-family:system-ui,-apple-system,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;line-height:1.5;color:#1f2328;background:#fff}@media (prefers-color-scheme:dark){body{color:#e6edf3;background:#0d1117}}h1{font-size:1.25rem;margin:0 0 .5rem}p{margin:0}</style></head><body><h1>${title}</h1><p>${body}</p></body></html>`;
  return new Response(html, {
    status: 400,
    headers: {
      ...NO_STORE_HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    },
  });
}

const LINK_UNUSABLE_TITLE = "This login link can't be used";
const LINK_UNUSABLE_BODY =
  'Go back to the desktop app and choose a login method again.';

function loopbackRedirect(
  flow: { redirectUri: string; state: string },
  result:
    | { code: string }
    | { challenge: string }
    | { error: DesktopSignInErrorCode },
  setCookies: string[] = [],
): Response {
  const target = new URL(flow.redirectUri);
  target.searchParams.set('state', decryptFlowCredential(flow.state));
  if ('code' in result) {
    target.searchParams.set('code', result.code);
  } else if ('challenge' in result) {
    target.searchParams.set('two_factor_challenge', result.challenge);
  } else {
    target.searchParams.set('error', result.error);
  }
  const headers = new Headers({
    ...NO_STORE_HEADERS,
    Location: target.toString(),
  });
  for (const cookie of setCookies) headers.append('Set-Cookie', cookie);
  return new Response(null, { status: 302, headers });
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

const REQUIRED_PROMPT: Record<DesktopSignInProviderId, string> = {
  google: 'select_account',
  github: 'select_account',
  'sso-server': 'login',
};

function withRequiredInteraction(
  provider: DesktopSignInProviderId,
  target: string,
): string {
  const url = new URL(target);
  const required = REQUIRED_PROMPT[provider];
  const prompts = (url.searchParams.get('prompt') ?? '')
    .split(' ')
    .filter(Boolean);
  if (!prompts.includes(required)) prompts.unshift(required);
  url.searchParams.set('prompt', prompts.join(' '));
  return url.toString();
}

function flowCallbackUrl(
  request: Request,
  leg: 'complete' | 'error',
  startCode: string,
): string {
  const url = new URL(
    `${DESKTOP_AUTH_FLOWS_PATH}/${leg}`,
    getRequestOriginFromHeaders(request),
  );
  url.searchParams.set('flow', startCode);
  return url.toString();
}

export async function resolveDesktopAuthFlowStart(
  request: Request,
): Promise<Response> {
  const startCode = new URL(request.url).searchParams.get('flow');
  if (!startCode) {
    return unboundPage(LINK_UNUSABLE_TITLE, LINK_UNUSABLE_BODY);
  }
  const flow = await prisma.desktopAuthFlow.findUnique({
    where: { startCodeHash: hashFlowSecret(startCode) },
  });
  const now = new Date();
  if (
    !flow ||
    flow.provider === 'email' ||
    flow.startedAt ||
    flow.completedAt ||
    flow.cancelledAt ||
    flow.expiresAt <= now
  ) {
    recordFlowOutcome('start_rejected', {
      provider: flow?.provider,
      flowCreatedAt: flow?.createdAt,
    });
    return unboundPage(LINK_UNUSABLE_TITLE, LINK_UNUSABLE_BODY);
  }

  const browserNonce = generateFlowSecret();
  const claimed = await prisma.desktopAuthFlow.updateMany({
    where: {
      id: flow.id,
      startedAt: null,
      completedAt: null,
      cancelledAt: null,
      expiresAt: { gt: now },
    },
    data: { startedAt: now, browserNonceHash: hashFlowSecret(browserNonce) },
  });
  if (claimed.count !== 1) {
    recordFlowOutcome('start_rejected', {
      provider: flow.provider,
      flowCreatedAt: flow.createdAt,
    });
    return unboundPage(LINK_UNUSABLE_TITLE, LINK_UNUSABLE_BODY);
  }
  if (!isDesktopSignInProviderId(flow.provider)) {
    return loopbackRedirect(flow, { error: 'provider_unavailable' });
  }
  const provider = flow.provider;
  let offered: boolean;
  try {
    offered = await isDesktopSignInProviderOffered(request, provider);
  } catch (error) {
    recordDesktopOAuthRequestDiagnostic(
      'warn',
      'desktop_auth_flow.start_failed',
      { provider, reason: 'provider_check_failed', ...safeErrorMeta(error) },
    );
    return loopbackRedirect(flow, { error: 'provider_error' });
  }
  if (!offered) {
    return loopbackRedirect(flow, { error: 'provider_unavailable' });
  }

  let response: Response;
  try {
    response = await authForRequest(request.headers).api.signInSocial({
      body: {
        provider,
        callbackURL: flowCallbackUrl(request, 'complete', startCode),
        errorCallbackURL: flowCallbackUrl(request, 'error', startCode),
      },
      headers: buildCleanAuthHeaders(request),
      asResponse: true,
    });
  } catch (error) {
    recordDesktopOAuthRequestDiagnostic(
      'warn',
      'desktop_auth_flow.start_failed',
      {
        provider,
        ...safeErrorMeta(error),
      },
    );
    return loopbackRedirect(flow, { error: 'provider_error' });
  }
  const data: unknown = await response.json().catch(() => null);
  const target =
    data && typeof data === 'object' && 'url' in data ? data.url : null;
  if (typeof target !== 'string' || !isHttpsUrl(target)) {
    recordDesktopOAuthRequestDiagnostic(
      'warn',
      'desktop_auth_flow.start_failed',
      {
        provider,
        status: response.status,
      },
    );
    return loopbackRedirect(flow, { error: 'provider_error' });
  }

  const providerState = new URL(target).searchParams.get('state');
  if (!providerState) {
    recordDesktopOAuthRequestDiagnostic(
      'warn',
      'desktop_auth_flow.start_failed',
      {
        provider,
        reason: 'missing_provider_state',
      },
    );
    return loopbackRedirect(flow, { error: 'provider_error' });
  }
  try {
    const recorded = await prisma.desktopAuthFlow.updateMany({
      where: { id: flow.id, providerStateHash: null },
      data: { providerStateHash: hashFlowSecret(providerState) },
    });
    if (recorded.count !== 1) throw new Error('provider state not recorded');
  } catch (error) {
    recordDesktopOAuthRequestDiagnostic(
      'warn',
      'desktop_auth_flow.start_failed',
      {
        provider,
        reason: 'provider_state_write_failed',
        ...safeErrorMeta(error),
      },
    );
    return loopbackRedirect(flow, { error: 'provider_error' });
  }

  const headers = new Headers({
    ...NO_STORE_HEADERS,
    Location: withRequiredInteraction(provider, target),
  });
  for (const cookie of response.headers.getSetCookie()) {
    headers.append('Set-Cookie', cookie);
  }
  headers.append(
    'Set-Cookie',
    buildNonceCookie(request, startCode, browserNonce),
  );
  recordFlowOutcome('started', { provider, flowCreatedAt: flow.createdAt });
  return new Response(null, { status: 302, headers });
}

type LoadedFlow = NonNullable<
  Awaited<ReturnType<typeof prisma.desktopAuthFlow.findUnique>>
>;

async function loadBoundFlow(
  request: Request,
): Promise<
  | { kind: 'bound'; flow: LoadedFlow; startCode: string }
  | { kind: 'unbound'; response: Response }
> {
  const startCode = new URL(request.url).searchParams.get('flow');
  if (!startCode) {
    return {
      kind: 'unbound',
      response: unboundPage(LINK_UNUSABLE_TITLE, LINK_UNUSABLE_BODY),
    };
  }
  const flow = await prisma.desktopAuthFlow.findUnique({
    where: { startCodeHash: hashFlowSecret(startCode) },
  });
  if (!flow || flow.provider === 'email') {
    recordFlowOutcome('flow_not_found');
    return {
      kind: 'unbound',
      response: unboundPage(LINK_UNUSABLE_TITLE, LINK_UNUSABLE_BODY),
    };
  }
  const nonce = readCookieValue(request, desktopAuthNonceCookieName(startCode));
  if (!nonce) {
    recordFlowOutcome('nonce_missing', {
      provider: flow.provider,
      flowCreatedAt: flow.createdAt,
    });
    return {
      kind: 'unbound',
      response: unboundPage(LINK_UNUSABLE_TITLE, LINK_UNUSABLE_BODY),
    };
  }
  if (
    !flow.browserNonceHash ||
    !flowSecretMatches(nonce, flow.browserNonceHash)
  ) {
    recordFlowOutcome('nonce_mismatch', {
      provider: flow.provider,
      flowCreatedAt: flow.createdAt,
    });
    return {
      kind: 'unbound',
      response: unboundPage(LINK_UNUSABLE_TITLE, LINK_UNUSABLE_BODY),
    };
  }
  return { kind: 'bound', flow, startCode };
}

async function failBoundFlow(
  request: Request,
  flow: LoadedFlow,
  startCode: string,
  outcome: FlowOutcome,
  error: DesktopSignInErrorCode,
  userId?: number,
): Promise<Response> {
  const burned = await prisma.desktopAuthFlow.updateMany({
    where: { id: flow.id, completedAt: null, cancelledAt: null },
    data: {
      completedAt: new Date(),
      ...(userId !== undefined ? { userId } : {}),
    },
  });
  recordFlowOutcome(burned.count === 1 ? outcome : 'completion_race', {
    provider: flow.provider,
    flowCreatedAt: flow.createdAt,
  });
  return loopbackRedirect(flow, { error }, [
    clearNonceCookie(request, startCode),
  ]);
}

export async function resolveDesktopAuthFlowComplete(
  request: Request,
): Promise<Response> {
  const bound = await loadBoundFlow(request);
  if (bound.kind === 'unbound') return bound.response;
  const { flow, startCode } = bound;
  const now = new Date();

  if (flow.completedAt || flow.cancelledAt || !flow.startedAt) {
    recordFlowOutcome('flow_used', {
      provider: flow.provider,
      flowCreatedAt: flow.createdAt,
    });
    return loopbackRedirect(flow, { error: 'flow_expired' }, [
      clearNonceCookie(request, startCode),
    ]);
  }
  if (flow.expiresAt <= now) {
    return failBoundFlow(
      request,
      flow,
      startCode,
      'flow_expired',
      'flow_expired',
    );
  }

  const authApi = authForRequest(request.headers).api;
  const session = await authApi.getSession({
    headers: request.headers,
    query: { disableCookieCache: true },
  });
  if (!session) {
    return failBoundFlow(
      request,
      flow,
      startCode,
      'no_session',
      'invalid_flow',
    );
  }
  if (
    session.session.createdAt.getTime() <
    flow.startedAt.getTime() - SESSION_FRESHNESS_SKEW_MS
  ) {
    return failBoundFlow(
      request,
      flow,
      startCode,
      'session_not_fresh',
      'invalid_flow',
    );
  }
  if (!flow.sessionId || String(session.session.id) !== flow.sessionId) {
    return failBoundFlow(
      request,
      flow,
      startCode,
      'session_not_bound',
      'invalid_flow',
    );
  }
  const user = await getFreshSessionUser(request, { disableCookieCache: true });
  if (!user || user.id !== Number(session.user.id)) {
    return failBoundFlow(
      request,
      flow,
      startCode,
      'session_user_mismatch',
      'invalid_flow',
    );
  }
  if (user.isAnonymous) {
    return failBoundFlow(
      request,
      flow,
      startCode,
      'anonymous_session',
      'invalid_flow',
      user.id,
    );
  }
  const linked = await prisma.account.findFirst({
    where: { userId: user.id, providerId: flow.provider },
    select: { id: true },
  });
  if (!linked) {
    return failBoundFlow(
      request,
      flow,
      startCode,
      'provider_mismatch',
      'invalid_flow',
      user.id,
    );
  }
  if (user.status === 'PENDING') {
    return failBoundFlow(
      request,
      flow,
      startCode,
      'account_pending',
      'account_pending',
      user.id,
    );
  }
  if (user.status !== 'ACTIVE') {
    return failBoundFlow(
      request,
      flow,
      startCode,
      'account_inactive',
      'account_inactive',
      user.id,
    );
  }

  if (!hasSatisfiedTwoFactorGate({ requestOrHeaders: request, user })) {
    const token = session.session.token;
    const challenge = generateFlowSecret();
    const issued = await prisma.desktopAuthFlow.updateMany({
      where: {
        id: flow.id,
        completedAt: null,
        cancelledAt: null,
        expiresAt: { gt: now },
      },
      data: {
        completedAt: now,
        userId: user.id,
        challengeCodeHash: hashFlowSecret(challenge),
        sessionTokenCiphertext: encryptFlowCredential(token),
        expiresAt: new Date(now.getTime() + DESKTOP_AUTH_TWO_FACTOR_TTL_MS),
      },
    });
    if (issued.count !== 1) {
      recordFlowOutcome('completion_race', {
        provider: flow.provider,
        flowCreatedAt: flow.createdAt,
      });
      return loopbackRedirect(flow, { error: 'flow_expired' }, [
        clearNonceCookie(request, startCode),
      ]);
    }
    recordFlowOutcome('two_factor_required', {
      provider: flow.provider,
      flowCreatedAt: flow.createdAt,
    });
    return loopbackRedirect(flow, { challenge }, [
      clearNonceCookie(request, startCode),
    ]);
  }

  const code = await prisma.$transaction(async (tx) => {
    const claimed = await tx.desktopAuthFlow.updateMany({
      where: {
        id: flow.id,
        completedAt: null,
        cancelledAt: null,
        expiresAt: { gt: now },
      },
      data: { completedAt: now, userId: user.id },
    });
    if (claimed.count !== 1) return null;
    return issueDesktopOAuthCode(tx, {
      userId: user.id,
      state: decryptFlowCredential(flow.state),
      codeChallenge: flow.codeChallenge,
      redirectUri: flow.redirectUri,
      clientName: flow.clientName,
      clientDeviceId: flow.clientDeviceId,
      clientVersion: flow.clientVersion,
      clientHostname: flow.clientHostname,
      createdIp: flow.createdIp,
      userAgent: flow.userAgent,
      guestUserId: flow.guestUserId,
    });
  });
  if (code === null) {
    recordFlowOutcome('completion_race', {
      provider: flow.provider,
      flowCreatedAt: flow.createdAt,
    });
    return loopbackRedirect(flow, { error: 'flow_expired' }, [
      clearNonceCookie(request, startCode),
    ]);
  }
  recordFlowOutcome('completed', {
    provider: flow.provider,
    flowCreatedAt: flow.createdAt,
  });
  return loopbackRedirect(flow, { code }, [
    clearNonceCookie(request, startCode),
  ]);
}

function classifyProviderError(value: string | null): {
  logged: string;
  reported: DesktopSignInErrorCode;
} {
  const logged =
    value && /^[a-z0-9_]{1,64}$/i.test(value) ? value : 'provider_error';
  if (logged === 'access_denied') return { logged, reported: 'access_denied' };
  if (logged === 'SIGN_UP_CLOSED' || logged === 'signup_disabled') {
    return { logged, reported: 'signup_closed' };
  }
  return { logged, reported: 'provider_error' };
}

export async function resolveDesktopAuthFlowError(
  request: Request,
): Promise<Response> {
  const bound = await loadBoundFlow(request);
  if (bound.kind === 'unbound') return bound.response;
  const { flow, startCode } = bound;
  const errors = new URL(request.url).searchParams.getAll('error');
  const classified = errors.some(
    (value) => classifyProviderError(value).reported === 'signup_closed',
  )
    ? { logged: 'SIGN_UP_CLOSED', reported: 'signup_closed' as const }
    : classifyProviderError(errors.at(-1) ?? null);
  const burned = await prisma.desktopAuthFlow.updateMany({
    where: { id: flow.id, completedAt: null, cancelledAt: null },
    data: { completedAt: new Date() },
  });
  recordFlowOutcome(burned.count === 1 ? 'provider_error' : 'completion_race', {
    provider: flow.provider,
    flowCreatedAt: flow.createdAt,
    providerError: classified.logged,
  });
  return loopbackRedirect(
    flow,
    { error: burned.count === 1 ? classified.reported : 'flow_expired' },
    [clearNonceCookie(request, startCode)],
  );
}

export async function resolveDesktopProviderErrorCallback(
  requestUrl: URL,
): Promise<string | null> {
  if (!requestUrl.pathname.startsWith('/api/auth/oauth2/callback/')) {
    return null;
  }
  const state = requestUrl.searchParams.get('state');
  if (!state) return null;
  try {
    const verification = await prisma.verification.findFirst({
      where: {
        identifier: oauthStateVerificationIdentifier(state),
        expiresAt: { gt: new Date() },
      },
      select: { value: true },
    });
    if (!verification) return null;
    const stored: unknown = JSON.parse(verification.value);
    if (
      typeof stored !== 'object' ||
      stored === null ||
      !('oauthState' in stored) ||
      stored.oauthState !== state ||
      !('expiresAt' in stored) ||
      typeof stored.expiresAt !== 'number' ||
      stored.expiresAt <= Date.now() ||
      !('errorURL' in stored) ||
      typeof stored.errorURL !== 'string'
    ) {
      return null;
    }
    const errorCallback = new URL(stored.errorURL, requestUrl.origin);
    const keys = Array.from(errorCallback.searchParams.keys());
    if (
      errorCallback.origin !== requestUrl.origin ||
      errorCallback.pathname !== `${DESKTOP_AUTH_FLOWS_PATH}/error` ||
      keys.length !== 1 ||
      keys[0] !== 'flow' ||
      errorCallback.hash
    ) {
      return null;
    }
    errorCallback.searchParams.set(
      'error',
      classifyProviderError(requestUrl.searchParams.get('error')).logged,
    );
    return errorCallback.toString();
  } catch {
    return null;
  }
}

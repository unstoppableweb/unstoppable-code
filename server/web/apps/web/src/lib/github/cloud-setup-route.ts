// ---------------------------------------------------------------------------
// Personal "GitHub for cloud" branch of the GitHub App's fixed Setup URL
// router, `GET /api/integrations/github/setup` (REG-3020).
//
// The route serves two flows. The organization branch (CAN-405) is unchanged;
// this module runs first and takes ONLY a request whose `state` verifies as a
// personal install state. Unsigned, tampered and organization states return
// `null` and continue through the organization branch.
//
// The routing decision (Task 8) runs before any session lookup or database
// access:
// - bounce: 303 once to the signed completion endpoint (with `bounced=1`) when
//   this host trusts its origin; no cookie change, since the nonce cookie is
//   not this host's;
// - reject (verified but expired or malformed, a second hop, an untrusted
//   completion origin): 303 to the neutral landing on this host;
// - complete: only where the signed completion origin and path equal this
//   request's public endpoint, which is derived from server configuration and
//   never from the gateway-rewritten request path. Then, in order:
//     1. malformed `installation_id`/`setup_action`: neutral error, nothing
//        consumed and no session lookup;
//     2. no session: the existing sign-in completion
//        (`/login?callbackURL=` → `/auth-complete` → callback) with a resume
//        path this module builds from validated values; the nonce cookie is
//        kept for the resumed request;
//     3. Cloud Git, rechecked immediately before completion; off answers
//        `unavailable` with no service call (the stored nonce expires
//        naturally);
//     4. `completeGitHubCloudInstall`, which verifies the state, user, endpoint,
//        cookie nonce and stored hash, and claims the attempt once.
//
// Landing (query contract in `./cloud-setup-outcome`):
// - success: the frontend origin and return path the service returned after
//   it validated the nonce;
// - `unavailable` and failures after the service's claim: the state's own
//   landing, only when the session user owns the state and the browser holds
//   this state's nonce cookie;
// - everything else (pre-validation failures, another user's state, untyped
//   errors): the neutral landing on this host, `/account/integrations`.
// A frontend origin is always re-checked (this endpoint's origin, or an exact
// allowed client origin) and the return path re-normalized.
//
// Each attempt has its own nonce cookie, selected only from verified state.
// Setup responses leave nonce cookies to expire after ten minutes; the
// server-side claim and generation checks enforce single use. A legacy shared
// cookie is read only when the attempt cookie is absent, so installs started
// before this change can finish. Logs carry enumerated values only, never a state,
// nonce, cookie, request value or provider message.
// ---------------------------------------------------------------------------

import { unstable_rethrow } from 'next/navigation';
import { AUTH_NAV_ROUTES } from '@/lib/account-api-contracts';
import { allowedClientOrigins } from '@/lib/backend-api/config';
import { checkBackendApiGatewayIngress } from '@/lib/backend-api/gateway-ingress';
import { CALLBACK_URL_PARAM, sanitizeCallbackURL } from '@/lib/callback-url';
import { isCloudGitEnabled } from '@/lib/cloud/cloud-git-enabled';
import { getRequestLog } from '@/lib/observability/request-context';
import { getRawRequestHostFromHeaders } from '@/lib/request-origin';
import { getCurrentSessionUser } from '@/lib/session-user';
import { completeGitHubCloudInstall } from './cloud-connection';
import { isGitHubCloudConnectionError } from './cloud-connection-errors';
import {
  decideGitHubCloudSetupRouting,
  GITHUB_CLOUD_DEFAULT_RETURN_TO,
  GITHUB_CLOUD_INSTALL_STATE_COOKIE,
  GITHUB_CLOUD_SETUP_SAME_ORIGIN_PATH,
  gitHubCloudInstallCookieName,
  resolveGitHubCloudSetupEndpoint,
  safeGitHubCloudReturnTo,
  type GitHubCloudInstallState,
  type GitHubCloudRequestFacts,
  type GitHubCloudSetupEndpoint,
} from './cloud-install-state';
import {
  GITHUB_CLOUD_SETUP_INTERNAL_ERROR,
  writeGitHubCloudSetupResult,
  type GitHubCloudSetupResult,
} from './cloud-setup-outcome';
import { constantTimeEqual } from './setup-state';

/** What the Setup route read from the request. */
export interface GitHubCloudSetupRequest {
  state: string | null;
  installationId: string | null;
  setupAction: string | null;
  /** The request carries the one-hop guard (`bounced=1`). */
  bounced: boolean;
  /** `(await getRequestOrigin()).origin`. */
  requestOrigin: string;
  /** Request cookie lookup; the verified state decides which name to read. */
  readCookie: (name: string) => string | undefined;
}

const SETUP_ACTIONS: ReadonlySet<string> = new Set([
  'install',
  'update',
  'request',
]);
/** GitHub's numeric id, canonical form (the service's own rule). */
const INSTALLATION_ID_PATTERN = /^[1-9]\d{0,18}$/;
/** A safe error name for logs: never a message. */
const SAFE_ERROR_NAME = /^[A-Za-z][A-Za-z0-9_.]{0,63}$/;

const STATE_INVALID: GitHubCloudSetupResult = {
  outcome: 'error',
  reason: 'github-cloud-state-invalid',
};

interface SetupCallback {
  action: string;
  /** Canonical id; `null` only for `request`. */
  installationId: string | null;
}

/** GitHub's callback parameters when well-formed, else `null`. */
function readSetupCallback(
  installationId: string | null,
  setupAction: string | null,
): SetupCallback | null {
  if (setupAction === null || !SETUP_ACTIONS.has(setupAction)) return null;
  const canonical =
    installationId !== null && INSTALLATION_ID_PATTERN.test(installationId)
      ? installationId
      : null;
  if (setupAction !== 'request' && canonical === null) return null;
  return { action: setupAction, installationId: canonical };
}

function redirect(location: string): Response {
  const headers = new Headers({
    Location: location,
    'Cache-Control': 'no-store',
  });
  return new Response(null, { status: 303, headers });
}

function resultRedirect(target: URL, result: GitHubCloudSetupResult): Response {
  const location = new URL(target);
  writeGitHubCloudSetupResult(location.searchParams, result);
  return redirect(location.toString());
}

/** This host's own Settings page: the landing for anything unverified. */
function neutralLanding(requestOrigin: string): URL {
  return new URL(GITHUB_CLOUD_DEFAULT_RETURN_TO, requestOrigin);
}

/**
 * A signed landing, re-checked before it is used: the frontend origin must be
 * this completion endpoint's own origin (same-origin deployment) or an exact
 * allowed client origin (split deployment), and the return path goes through
 * the return-path policy again. `null` when either check fails.
 */
function checkedLanding(
  frontendOrigin: string,
  returnTo: string,
  endpoint: GitHubCloudSetupEndpoint,
): URL | null {
  if (
    frontendOrigin !== endpoint.origin &&
    !allowedClientOrigins().includes(frontendOrigin)
  ) {
    return null;
  }
  let landing: URL;
  try {
    landing = new URL(safeGitHubCloudReturnTo(returnTo), frontendOrigin);
  } catch {
    return null;
  }
  return landing.origin === frontendOrigin ? landing : null;
}

/**
 * Send a signed-out browser through the existing sign-in completion, back to
 * this route with GitHub's validated parameters. `callbackURL` is our own
 * same-origin route path, kept intact by the shared callback rule that
 * `/login` and `/auth-complete` apply.
 */
function signInToResume(
  loginOrigin: string,
  state: string,
  callback: SetupCallback,
  fallback: URL,
): Response {
  const resume = new URLSearchParams();
  if (callback.installationId !== null) {
    resume.set('installation_id', callback.installationId);
  }
  resume.set('setup_action', callback.action);
  resume.set('state', state);
  const resumePath = `${GITHUB_CLOUD_SETUP_SAME_ORIGIN_PATH}?${resume.toString()}`;
  if (sanitizeCallbackURL(resumePath) !== resumePath) {
    return resultRedirect(fallback, STATE_INVALID);
  }
  const login = new URL(AUTH_NAV_ROUTES.login, loginOrigin);
  login.searchParams.set(CALLBACK_URL_PARAM, resumePath);
  getRequestLog().info('github_cloud.setup_sign_in_required');
  return redirect(login.toString());
}

function errorName(error: unknown): string {
  if (!(error instanceof Error)) return 'NonError';
  return SAFE_ERROR_NAME.test(error.name) ? error.name : 'Error';
}

/** A completion on this endpoint, decided before the session or service. */
interface Completion {
  rawState: string;
  state: GitHubCloudInstallState;
  endpoint: GitHubCloudSetupEndpoint;
  callback: SetupCallback;
  cookieNonce: string | undefined;
  /** This host's own Settings page. */
  fallback: URL;
  /** The state's own re-checked landing; only when the browser holds it. */
  signedLanding: URL | null;
}

/** `null` for a malformed callback: nothing is looked up or consumed. */
function prepareCompletion(
  input: GitHubCloudSetupRequest,
  rawState: string,
  state: GitHubCloudInstallState,
  facts: GitHubCloudRequestFacts,
): Completion | null {
  const endpoint = resolveGitHubCloudSetupEndpoint(facts);
  const callback = readSetupCallback(input.installationId, input.setupAction);
  if (endpoint === null || callback === null) return null;
  // Prefer the exact attempt. Never let a present but invalid scoped cookie
  // fall back to the legacy name. New Connect responses only issue scoped names.
  const cookieNonce =
    input.readCookie(gitHubCloudInstallCookieName(state.nonce)) ??
    input.readCookie(GITHUB_CLOUD_INSTALL_STATE_COOKIE);
  // Only a matching request nonce permits the signed landing before the service
  // claims it. The service independently checks the nonce and stored generation.
  const hasRequestNonce =
    cookieNonce !== undefined && constantTimeEqual(cookieNonce, state.nonce);
  return {
    rawState,
    state,
    endpoint,
    callback,
    cookieNonce,
    fallback: neutralLanding(input.requestOrigin),
    signedLanding: hasRequestNonce
      ? checkedLanding(state.frontendOrigin, state.returnTo, endpoint)
      : null,
  };
}

function failureRedirect(
  error: unknown,
  completion: Completion,
  ownLanding: URL | null,
): Response {
  const { fallback } = completion;
  if (isGitHubCloudConnectionError(error)) {
    getRequestLog().warn('github_cloud.setup_failed', { reason: error.code });
    // `state-invalid` is the service's answer before (or instead of) its
    // claim: the nonce was never validated, so the landing stays neutral.
    const target =
      error.code === 'github-cloud-state-invalid'
        ? fallback
        : (ownLanding ?? fallback);
    return resultRedirect(target, { outcome: 'error', reason: error.code });
  }
  getRequestLog().error('github_cloud.setup_failed', {
    reason: GITHUB_CLOUD_SETUP_INTERNAL_ERROR,
    errorName: errorName(error),
  });
  return resultRedirect(fallback, {
    outcome: 'error',
    reason: GITHUB_CLOUD_SETUP_INTERNAL_ERROR,
  });
}

/** The service validates the nonce and claims the attempt once. */
async function completeWithService(
  userId: number,
  completion: Completion,
  ownLanding: URL | null,
): Promise<Response> {
  const { endpoint, callback, fallback } = completion;
  try {
    const done = await completeGitHubCloudInstall(
      { id: userId },
      {
        state: completion.rawState,
        installationId: callback.installationId,
        setupAction: callback.action,
        cookieNonce: completion.cookieNonce,
        completionOrigin: endpoint.origin,
        completionPath: endpoint.path,
      },
    );
    return resultRedirect(
      checkedLanding(done.frontendOrigin, done.returnTo, endpoint) ?? fallback,
      { outcome: done.outcome },
    );
  } catch (error) {
    unstable_rethrow(error);
    return failureRedirect(error, completion, ownLanding);
  }
}

async function completeHere(
  request: Request,
  input: GitHubCloudSetupRequest,
  rawState: string,
  state: GitHubCloudInstallState,
  facts: GitHubCloudRequestFacts,
): Promise<Response> {
  const completion = prepareCompletion(input, rawState, state, facts);
  if (completion === null) {
    getRequestLog().warn('github_cloud.setup_rejected', {
      reason: 'malformed-callback',
    });
    return resultRedirect(neutralLanding(input.requestOrigin), STATE_INVALID);
  }

  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) {
    // A refused signed-in user (inactive, second factor pending) keeps the
    // session gate's own answer, as the organization branch does.
    if (auth.response.status !== 401) return auth.response;
    return signInToResume(
      completion.signedLanding?.origin ?? input.requestOrigin,
      rawState,
      completion.callback,
      completion.fallback,
    );
  }
  const ownLanding =
    auth.user.id === state.userId ? completion.signedLanding : null;

  if (!isCloudGitEnabled()) {
    getRequestLog().info('github_cloud.setup_unavailable');
    return resultRedirect(ownLanding ?? completion.fallback, {
      outcome: 'unavailable',
    });
  }
  return completeWithService(auth.user.id, completion, ownLanding);
}

/**
 * Handle a Setup-URL request that carries a verified personal install state.
 * Returns `null` for every other request (no state, an unsigned or tampered
 * state, an organization state): the organization branch handles those
 * unchanged.
 */
export async function handleGitHubCloudSetup(
  request: Request,
  input: GitHubCloudSetupRequest,
): Promise<Response | null> {
  const rawState = input.state;
  if (rawState === null) return null;
  const facts: GitHubCloudRequestFacts = {
    requestOrigin: input.requestOrigin,
    requestHost: getRawRequestHostFromHeaders(request),
    gatewayIngress: checkBackendApiGatewayIngress(request.headers),
  };
  const decision = decideGitHubCloudSetupRouting({
    ...facts,
    state: rawState,
    installationId: input.installationId,
    setupAction: input.setupAction,
    bounced: input.bounced,
  });
  switch (decision.action) {
    case 'not-personal':
      return null;
    case 'bounce':
      return redirect(decision.location);
    case 'reject':
      getRequestLog().warn('github_cloud.setup_rejected', {
        reason: decision.reason,
      });
      return resultRedirect(neutralLanding(input.requestOrigin), STATE_INVALID);
    case 'complete':
      return completeHere(request, input, rawState, decision.state, facts);
  }
}

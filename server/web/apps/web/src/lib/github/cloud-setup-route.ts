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

export interface GitHubCloudSetupRequest {
  state: string | null;
  installationId: string | null;
  setupAction: string | null;
  bounced: boolean;
  requestOrigin: string;
  readCookie: (name: string) => string | undefined;
}

const SETUP_ACTIONS: ReadonlySet<string> = new Set([
  'install',
  'update',
  'request',
]);
const INSTALLATION_ID_PATTERN = /^[1-9]\d{0,18}$/;
const SAFE_ERROR_NAME = /^[A-Za-z][A-Za-z0-9_.]{0,63}$/;

const STATE_INVALID: GitHubCloudSetupResult = {
  outcome: 'error',
  reason: 'github-cloud-state-invalid',
};

interface SetupCallback {
  action: string;
  installationId: string | null;
}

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

function neutralLanding(requestOrigin: string): URL {
  return new URL(GITHUB_CLOUD_DEFAULT_RETURN_TO, requestOrigin);
}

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

interface Completion {
  rawState: string;
  state: GitHubCloudInstallState;
  endpoint: GitHubCloudSetupEndpoint;
  callback: SetupCallback;
  cookieNonce: string | undefined;
  fallback: URL;
  signedLanding: URL | null;
}

function prepareCompletion(
  input: GitHubCloudSetupRequest,
  rawState: string,
  state: GitHubCloudInstallState,
  facts: GitHubCloudRequestFacts,
): Completion | null {
  const endpoint = resolveGitHubCloudSetupEndpoint(facts);
  const callback = readSetupCallback(input.installationId, input.setupAction);
  if (endpoint === null || callback === null) return null;
  const cookieNonce =
    input.readCookie(gitHubCloudInstallCookieName(state.nonce)) ??
    input.readCookie(GITHUB_CLOUD_INSTALL_STATE_COOKIE);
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

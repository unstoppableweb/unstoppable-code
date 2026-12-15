import type { CanopyAccountResponse } from '@canopy/protocol/canopy-server';
import { normalizePersonalOrganizationId } from '@canopy/protocol/workspace-context';
import { createHash, randomBytes } from 'node:crypto';
import { normalizeMemorySearchOrganizationExternalIds } from '@canopy/desktop-shared/lib/org-memory';
import { createServer, type Server, type ServerResponse } from 'node:http';
import os from 'node:os';
import { app } from 'electron';
import { BRAND } from '@canopy/brand/current';
import type {
  CanopyCloudAccountPublicState,
  CanopyServerStatus,
} from '@canopy/desktop-shared/types';
import { REQUIRED_CANOPY_SERVER_CAPABILITIES } from '@canopy/protocol/canopy-server';
import type {
  CanopyOrgBillingState,
  CanopyOrgEnforcedSettings,
  CanopyServerAccountInfo,
} from '@canopy/protocol/canopy-server';
import {
  normalizeOrgEnforcedSettingsWithStatus,
  modelGatewayAccountFields,
} from '@canopy/desktop-shared/lib/org-enforced-parsing';
import { normalizeOrgBillingStates } from '@canopy/desktop-shared/lib/org-billing-state-parsing';
import type {
  CanopyOrganizationSummary,
  CanopyTeamSummary,
} from '@canopy/protocol/pipelines';
import { classifyError } from '@canopy/protocol/app-errors';
import { classifyFetchFailure } from '@canopy/desktop-shared/node/lib/app-error-classification';
import { getCanopyCloudBaseUrl } from './config';
import { OAuthLoginEndedError } from './oauth-login-errors';
import { parseAuthoritativeOrganizationSnapshot } from './organization-snapshot';
import {
  type CanopyCloudAccountEntry,
  saveCanopyCloudAccount,
  toPublicCanopyCloudAccountState,
} from '../lib/canopy-cloud-account-store';
import { writeBrandedCallbackPage } from '../lib/branded-callback-page';
import { openExternalGuarded } from '../lib/open-external';
import { focusMainWindow } from '../lib/main-window-focus';
import { isE2eBuild } from '../lib/e2e-gate';
import { reserveServerPort } from '../lib/loopback-listeners';
import { isRecord } from '../lib/type-guards';
import { getInstallId } from '../lib/install-identity';
import { getObservabilityService } from '../observability';
import type {
  CloudOAuthDiagnosticOutcome,
  CloudOAuthDiagnosticStage,
  CloudOAuthFailureClass,
  CloudOAuthMethod,
  CloudOAuthProviderError,
} from '../observability/types';
import {
  normalizeDesktopSignInErrorCode,
  parseDesktopSignInOptions,
  parseDesktopSignInStepResponse,
  type DesktopSignInErrorCode,
  type DesktopSignInOptions,
  type DesktopSignInProviderId,
  type DesktopSignInStepResponse,
} from '@canopy/protocol/canopy-server/desktop-sign-in';

const CALLBACK_PATH = '/desktop-connect';
const LOGIN_TIMEOUT_MS = 10 * 60_000;
const CALLBACK_DRAIN_TIMEOUT_MS = 250;

/**
 * Requests to this loopback server still carry an authorization code in their
 * URL even when they are rejected, so the not-found response gets the same
 * no-cache / no-referrer / no-sniff treatment as the rendered pages.
 */
const NOT_FOUND_HEADERS: Record<string, string> = {
  'Content-Type': 'text/plain; charset=utf-8',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

interface DesktopOAuthTokenResponse {
  token: string;
  userApiKey: { id: string };
  account: CanopyServerAccountInfo;
  capabilities: readonly string[];
  memorySearchOrganizationExternalId?: string;
  /** Normalized eligible memory orgs (CAN-3457); empty when none. */
  memorySearchOrganizationExternalIds: string[];
  personalOrganizationId?: string;
  personalModelGateway?: CanopyAccountResponse['personalModelGateway'];
  personalModelGateways?: CanopyAccountResponse['personalModelGateways'];
  personalModelGatewayEnforcementUnavailable?: boolean;
  personalModelGatewayConfig?: CanopyAccountResponse['personalModelGatewayConfig'];
  organizationModelGatewayConfigs?: CanopyAccountResponse['organizationModelGatewayConfigs'];
  organizations: CanopyOrganizationSummary[];
  teams: CanopyTeamSummary[];
  enforcedSettings: CanopyOrgEnforcedSettings[];
  telemetryEnforcementUnavailable?: boolean;
  modelGatewayEnforcementUnavailable: boolean;
  /** Per-org billing state (CAN-2311). Empty ⇒ nothing lapsed. */
  orgBillingStates: CanopyOrgBillingState[];
  /**
   * Present only when the sign-in consumed a guest-link ticket (CAN-934):
   * `true` when the guest's data was re-owned onto the real user, `false` when
   * the merge failed (sign-in still succeeds — fail open). Absent for ordinary
   * sign-ins with no guest to merge.
   */
  guestDataMerged?: boolean;
}

interface PendingLogin {
  cancel: (reason: string) => void;
}

interface CanopyCloudOAuthLoginResult {
  status: CanopyServerStatus;
  account: CanopyCloudAccountPublicState;
  guestDataMerged?: boolean;
}

/**
 * How an in-app sign-in attempt ended (CAN-10018). Credentials, codes,
 * challenges and the PKCE verifier never appear here: they stay in this
 * module. A `two_factor_required` outcome leaves a pending challenge that
 * {@link completeCanopyCloudTwoFactor} redeems.
 */
export type CanopyCloudLoginOutcome =
  | ({ outcome: 'signed_in' } & CanopyCloudOAuthLoginResult)
  | { outcome: 'two_factor_required' }
  | { outcome: 'verification_required' }
  | { outcome: 'ok' }
  | {
      outcome: 'refused';
      error: DesktopSignInErrorCode;
      retryAfterSeconds?: number;
    };

/**
 * The redirect URI the server records on codes it returns directly over
 * HTTPS (email sign-in, second factor). Mirrors the web constant; the
 * exchange requires it back exactly.
 */
const DESKTOP_DIRECT_REDIRECT_URI = 'urn:x-desktop-auth:direct';
const DIRECT_STEP_TIMEOUT_MS = 30_000;
const TWO_FACTOR_PENDING_TTL_MS = 5 * 60_000;

/**
 * A second factor the server is waiting for. Main-only: the challenge and the
 * verifier never leave this process, so a renderer compromise cannot replay
 * them elsewhere, and only this desktop can finish the sign-in.
 */
interface PendingTwoFactor {
  challenge: string;
  codeVerifier: string;
  redirectUri: string;
  correlationId: string;
  clientName: string;
  clientDeviceId: string;
  clientVersion: string | null;
  clientHostname: string | null;
  method: CloudOAuthMethod;
  startedAtMs: number;
  expiresAtMs: number;
}

let pendingTwoFactor: PendingTwoFactor | null = null;

/**
 * Forgets a waiting second factor and ends it server-side too, so the session
 * token the server holds for it is dropped now rather than at expiry. Best
 * effort; proven by the verifier.
 */
function dropPendingTwoFactor(): void {
  const pending = pendingTwoFactor;
  pendingTwoFactor = null;
  if (!pending) return;
  try {
    const baseUrl = getCanopyCloudBaseUrl();
    void postDirect(baseUrl, 'flows/cancel', {
      challenge: pending.challenge,
      codeVerifier: pending.codeVerifier,
    }).catch(() => undefined);
  } catch {
    // No configured server: nothing to cancel.
  }
}

export function hasPendingCanopyCloudTwoFactor(): boolean {
  if (pendingTwoFactor && pendingTwoFactor.expiresAtMs <= Date.now()) {
    pendingTwoFactor = null;
  }
  return pendingTwoFactor !== null;
}

function recordOAuthDiagnostic(input: {
  kind:
    | 'cloud_oauth_login_stage'
    | 'cloud_oauth_login_failed'
    | 'cloud_oauth_callback_rejected';
  stage: CloudOAuthDiagnosticStage;
  outcome?: CloudOAuthDiagnosticOutcome;
  reason?: string;
  failureClass?: CloudOAuthFailureClass;
  httpStatus?: number | null;
  providerError?: CloudOAuthProviderError;
  startedAtMs: number;
  correlationId: string;
  loopbackPort?: number;
  clientDeviceId: string;
  method?: CloudOAuthMethod;
  refusal?: DesktopSignInErrorCode;
}): void {
  try {
    getObservabilityService().recordAppDiagnostic({
      version: 1,
      timestamp: new Date().toISOString(),
      kind: input.kind,
      cloudOAuthStage: input.stage,
      cloudOAuthOutcome: input.outcome,
      reason: input.reason,
      cloudOAuthFailureClass: input.failureClass,
      cloudOAuthHttpStatus: input.httpStatus,
      cloudOAuthProviderError: input.providerError,
      cloudOAuthDurationMs: Math.max(0, Date.now() - input.startedAtMs),
      cloudOAuthCorrelationId: input.correlationId,
      cloudOAuthPlatform: process.platform,
      cloudOAuthAppVersion: app?.getVersion?.() ?? null,
      cloudOAuthLoopbackPort: input.loopbackPort,
      cloudOAuthClientDeviceId: input.clientDeviceId,
      ...(input.method ? { cloudOAuthMethod: input.method } : {}),
      ...(input.refusal ? { cloudOAuthRefusal: input.refusal } : {}),
    });
  } catch {
    // OAuth diagnostics are best-effort and must never alter sign-in behavior.
  }
}

/**
 * Thrown inside the commit mutex when the login was cancelled or superseded
 * while it was queued behind another commit. Distinguishes "the user backed
 * out" from "the write failed", which need different callback copy.
 */
class LoginAbandonedError extends Error {
  constructor() {
    super('OAuth login was abandoned before its commit.');
    this.name = 'LoginAbandonedError';
  }
}

class CloudOAuthExchangeError extends Error {
  constructor(
    message: string,
    public readonly failureClass: CloudOAuthFailureClass,
    public readonly httpStatus: number | null,
  ) {
    super(message);
    this.name = 'CloudOAuthExchangeError';
  }
}

let pendingLogin: PendingLogin | null = null;

function createPkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

function writeSuccessPage(
  response: ServerResponse,
  accountName: string | null | undefined,
): void {
  const name = accountName?.trim() ?? '';
  const readyLine = `${BRAND.displayName} Desktop is ready to go.`;
  writeBrandedCallbackPage(response, 200, {
    tone: 'success',
    title: 'Desktop connected',
    // Segments rather than a matched substring: a short account name such as
    // `in` or `as` would otherwise emphasize the wrong word in this sentence.
    message: name
      ? [
          { text: `You're signed in as ` },
          { text: name, emphasis: true },
          { text: `. ${readyLine}` },
        ]
      : `You're signed in. ${readyLine}`,
    hint: `You can close this tab and return to ${BRAND.displayName} Desktop.`,
    scrubQuery: true,
  });
}

/**
 * Shown when a callback arrives for a login that has already settled. The
 * outcome is deliberately not restated here: this request did not determine it,
 * and claiming either success or cancellation could contradict what the desktop
 * app is showing.
 */
function writeAlreadyFinishedPage(response: ServerResponse): void {
  writeBrandedCallbackPage(response, 200, {
    tone: 'neutral',
    title: 'Login finished',
    message: `This login link has already been used. Check ${BRAND.displayName} Desktop for the result.`,
    hint: `You can close this tab.`,
    scrubQuery: true,
  });
}

/**
 * Shown to a duplicate callback that lost the race to claim this login — a
 * browser prefetch or a reload landing while the first request is still
 * running. The sign-in is very likely succeeding on the other request, so a
 * bare 404 would misrepresent it.
 */
function writeSignInInProgressPage(response: ServerResponse): void {
  writeBrandedCallbackPage(response, 200, {
    tone: 'neutral',
    title: 'Finishing login',
    message: `${BRAND.displayName} Desktop is completing this login.`,
    hint: `You can close this tab.`,
    scrubQuery: true,
  });
}

/**
 * The account needs its second factor, which the person enters in the desktop
 * app (CAN-10018). The tab only points them back.
 */
function writeTwoFactorPage(response: ServerResponse): void {
  writeBrandedCallbackPage(response, 200, {
    tone: 'neutral',
    title: 'Finish in the app',
    message: `Enter your two-factor code in ${BRAND.displayName} Desktop to finish logging in.`,
    hint: `You can close this tab.`,
    scrubQuery: true,
  });
}

/**
 * The server refused an in-app sign-in with a closed code. The desktop shows
 * the explanation and next step; the tab only points back to it.
 */
function writeRefusedPage(
  response: ServerResponse,
  error: DesktopSignInErrorCode,
): void {
  writeBrandedCallbackPage(response, 200, {
    tone: error === 'access_denied' ? 'neutral' : 'error',
    title: error === 'access_denied' ? 'Login cancelled' : `Couldn't log in`,
    message: `Head back to ${BRAND.displayName} Desktop to continue.`,
    hint: `You can close this tab.`,
    scrubQuery: true,
  });
}

/**
 * Errors stay on `200`: the browser is rendering a page for a human, not
 * consuming an API response.
 */
function writeErrorPage(response: ServerResponse, detail: string): void {
  writeBrandedCallbackPage(response, 200, {
    tone: 'error',
    title: `Couldn't connect`,
    message: `Head back to ${BRAND.displayName} Desktop and try again.`,
    detail,
    scrubQuery: true,
  });
}

/**
 * Persists the freshly minted credential, then applies any org-enforced
 * settings on a best-effort basis.
 *
 * The write runs while the browser request is still open, before the success
 * page is written and before the desktop window is raised: if secure storage
 * fails, the sign-in has not actually completed, and showing "Desktop
 * connected" plus stealing focus would contradict the IPC rejection the
 * renderer is about to surface.
 *
 * The account write is the whole commit, and the only step that can fail the
 * login. Applying org-enforced settings deliberately happens *after* this
 * returns (see `applyEnforcedSettingsInBackground`): it cannot fail the login,
 * and it can reach a 15s-bounded network probe, so gating the browser response
 * on it would leave the user on a blank tab for a step that does not affect
 * the outcome.
 *
 * There is deliberately no deadline around the write: it is local
 * (`safeStorage.encryptString` plus `mkdir`/`writeFile`), and a `Promise.race`
 * deadline cannot cancel its loser — an orphaned write landing after a
 * rollback is strictly worse than no deadline, because it resurrects a
 * credential the user was told had failed.
 */
async function persistCompletedLogin(
  tokenResponse: DesktopOAuthTokenResponse,
): Promise<CanopyCloudOAuthLoginResult> {
  const now = new Date().toISOString();
  const nextAccount: CanopyCloudAccountEntry = {
    apiKey: tokenResponse.token,
    authMode: 'oauth',
    credentialSource: 'oauth_desktop',
    serverApiKeyId: tokenResponse.userApiKey.id,
    capabilities: [...tokenResponse.capabilities],
    ...(tokenResponse.memorySearchOrganizationExternalId
      ? {
          memorySearchOrganizationExternalId:
            tokenResponse.memorySearchOrganizationExternalId,
        }
      : {}),
    memorySearchOrganizationExternalIds: [
      ...tokenResponse.memorySearchOrganizationExternalIds,
    ],
    account: tokenResponse.account,
    ...(tokenResponse.personalOrganizationId
      ? { personalOrganizationId: tokenResponse.personalOrganizationId }
      : {}),
    organizations: tokenResponse.organizations,
    teams: tokenResponse.teams,
    ...modelGatewayAccountFields(tokenResponse),
    ...(tokenResponse.personalModelGatewayEnforcementUnavailable
      ? { personalModelGatewayEnforcementUnavailable: true }
      : {}),
    enforcedSettings: tokenResponse.enforcedSettings,
    telemetryEnforcementUnavailable:
      tokenResponse.telemetryEnforcementUnavailable === true,
    modelGatewayEnforcementUnavailable:
      tokenResponse.modelGatewayEnforcementUnavailable,
    orgBillingStates: tokenResponse.orgBillingStates,
    createdAt: now,
    updatedAt: now,
  };
  const saved = await saveCanopyCloudAccount(nextAccount);

  const publicAccount = toPublicCanopyCloudAccountState(saved);

  return {
    status: {
      authenticated: true,
      account: tokenResponse.account,
      capabilities: [...tokenResponse.capabilities],
      missingCapabilities: REQUIRED_CANOPY_SERVER_CAPABILITIES.filter(
        (capability) => !tokenResponse.capabilities.includes(capability),
      ),
      organizations: tokenResponse.organizations,
      teams: tokenResponse.teams,
      ...modelGatewayAccountFields(tokenResponse),
      ...(tokenResponse.personalModelGatewayEnforcementUnavailable
        ? { personalModelGatewayEnforcementUnavailable: true }
        : {}),
      enforcedSettings: tokenResponse.enforcedSettings,
      ...(tokenResponse.modelGatewayEnforcementUnavailable
        ? { modelGatewayEnforcementUnavailable: true }
        : {}),
      orgBillingStates: tokenResponse.orgBillingStates,
      error: null,
    },
    account: publicAccount,
    ...(typeof tokenResponse.guestDataMerged === 'boolean'
      ? { guestDataMerged: tokenResponse.guestDataMerged }
      : {}),
  };
}

/**
 * Applies org-enforced settings without blocking the browser response.
 *
 * `applyEnforcedSettings` already isolates every individual applier failure and
 * resolves, so the only way it rejects is the dynamic import failing — and by
 * this point the credential is on disk, so failing the login would contradict
 * it and rolling back would sign the user out of the session this login just
 * overwrote. It can also reach a 15s-bounded entitlements probe on a fresh
 * sign-in, which has no business holding the browser response open.
 *
 * This returns its promise rather than being fire-and-forget, and
 * `runCanopyCloudOAuthLogin` awaits it before resolving the IPC. The token
 * response supplies the authoritative policy snapshot; callers can proceed
 * immediately without another account probe once this apply finishes. These
 * policies gate prohibited telemetry scopes and blocked models, so login
 * completion must not race their application.
 *
 * It never rejects, so awaiting it cannot fail a committed login.
 */
function applyEnforcedSettingsDetached(
  account: CanopyCloudAccountPublicState,
): Promise<void> {
  const next = enforcedSettingsMutex.then(async (): Promise<void> => {
    try {
      const { applyEnforcedSettings } =
        await import('../services/org-enforced-settings');
      await applyEnforcedSettings(account);
    } catch (error) {
      // eslint-disable-next-line no-console
      console.warn(
        '[canopy-cloud-oauth] enforced settings could not be applied after sign-in:',
        error,
      );
    }
  });
  enforcedSettingsMutex = next;
  return next;
}

function closeServer(server: Server): Promise<void> {
  if (!server.listening) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    // Let the confirmation/error response drain, but do not let an unfinished
    // browser request keep a cancelled or completed login IPC pending. Stopping
    // admission before the bounded drain also prevents new connections racing
    // the forced cleanup. The credential commit has already settled here.
    const timer = setTimeout(() => {
      server.closeAllConnections();
    }, CALLBACK_DRAIN_TIMEOUT_MS);
    timer.unref();
    server.close(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function readErrorResponse(response: Response): Promise<string> {
  return response
    .json()
    .then((payload: unknown) => {
      if (
        payload &&
        typeof payload === 'object' &&
        'error' in payload &&
        typeof payload.error === 'string'
      ) {
        return payload.error;
      }
      return `${response.status} ${response.statusText}`.trim();
    })
    .catch(() => `${response.status} ${response.statusText}`.trim());
}

function invalidTokenResponse(): never {
  throw new Error('OAuth token response was invalid.');
}

function readStringField(
  record: Record<string, unknown>,
  field: string,
): string {
  const value = record[field];
  return typeof value === 'string' ? value : invalidTokenResponse();
}

function parseAccountInfo(value: unknown): CanopyServerAccountInfo {
  if (!isRecord(value)) {
    invalidTokenResponse();
  }
  const role = value.role;
  if (role !== 'VIEWER' && role !== 'DEVELOPER' && role !== 'ADMIN') {
    invalidTokenResponse();
  }
  return {
    id: readStringField(value, 'id'),
    name: readStringField(value, 'name'),
    email: readStringField(value, 'email'),
    role,
    ...(typeof value.image === 'string' && value.image.trim().length > 0
      ? { image: value.image }
      : {}),
  };
}

function parseOrganization(value: unknown): CanopyOrganizationSummary {
  if (!isRecord(value)) {
    invalidTokenResponse();
  }
  return {
    id: readStringField(value, 'id'),
    name: readStringField(value, 'name'),
    createdAt: readStringField(value, 'createdAt'),
    updatedAt: readStringField(value, 'updatedAt'),
  };
}

function parseTeam(value: unknown): CanopyTeamSummary {
  if (!isRecord(value)) {
    invalidTokenResponse();
  }
  return {
    id: readStringField(value, 'id'),
    name: readStringField(value, 'name'),
    organization: parseOrganization(value.organization),
    createdAt: readStringField(value, 'createdAt'),
    updatedAt: readStringField(value, 'updatedAt'),
  };
}

function parseStringArray(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    !value.every((entry) => typeof entry === 'string')
  ) {
    invalidTokenResponse();
  }
  return value;
}

function parseArray<T>(value: unknown, parser: (entry: unknown) => T): T[] {
  if (!Array.isArray(value)) {
    invalidTokenResponse();
  }
  return value.map(parser);
}

function parseDesktopOAuthTokenResponse(
  value: unknown,
): DesktopOAuthTokenResponse {
  if (!isRecord(value) || !isRecord(value.userApiKey)) {
    invalidTokenResponse();
  }
  const organizations = parseAuthoritativeOrganizationSnapshot(
    value.organizations,
  );
  if (organizations === null) invalidTokenResponse();
  const normalizedEnforcement = normalizeOrgEnforcedSettingsWithStatus(
    value.enforcedSettings,
  );
  const personalOrganizationId = normalizePersonalOrganizationId(
    value.personalOrganizationId,
  );
  return {
    ...(personalOrganizationId ? { personalOrganizationId } : {}),
    token: readStringField(value, 'token'),
    userApiKey: {
      id: readStringField(value.userApiKey, 'id'),
    },
    account: parseAccountInfo(value.account),
    capabilities: parseStringArray(value.capabilities),
    ...(typeof value.memorySearchOrganizationExternalId === 'string' &&
    value.memorySearchOrganizationExternalId.trim().length > 0
      ? {
          memorySearchOrganizationExternalId:
            value.memorySearchOrganizationExternalId.trim(),
        }
      : {}),
    memorySearchOrganizationExternalIds:
      normalizeMemorySearchOrganizationExternalIds(
        value.memorySearchOrganizationExternalIds,
        value.memorySearchOrganizationExternalId,
      ),
    organizations,
    teams: parseArray(value.teams, parseTeam),
    ...modelGatewayAccountFields(value),
    enforcedSettings: normalizedEnforcement.settings,
    ...(normalizedEnforcement.telemetryEnforcementUnavailable === true
      ? { telemetryEnforcementUnavailable: true }
      : {}),
    modelGatewayEnforcementUnavailable:
      normalizedEnforcement.modelGatewayEnforcementUnavailable,
    orgBillingStates: normalizeOrgBillingStates(value.orgBillingStates),
    ...(typeof value.guestDataMerged === 'boolean'
      ? { guestDataMerged: value.guestDataMerged }
      : {}),
  };
}

async function exchangeCode(input: {
  baseUrl: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
  clientName: string;
  clientDeviceId: string;
  clientVersion: string | null;
  clientHostname: string | null;
  correlationId: string;
  signal: AbortSignal;
}): Promise<DesktopOAuthTokenResponse> {
  let response: Response;
  try {
    response = await fetch(
      `${input.baseUrl}/api/v1/${BRAND.web.apiNamespace}/desktop-auth/token`,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        signal: input.signal,
        body: JSON.stringify({
          grantType: 'authorization_code',
          code: input.code,
          codeVerifier: input.codeVerifier,
          redirectUri: input.redirectUri,
          clientName: input.clientName,
          clientDeviceId: input.clientDeviceId,
          clientVersion: input.clientVersion,
          clientHostname: input.clientHostname,
          correlationId: input.correlationId,
        }),
      },
    );
  } catch (error) {
    // Offline and unreachable-service evidence comes from the fetch failure
    // itself; an aborted fetch stays unclassified.
    throw classifyFetchFailure(
      error,
      new CloudOAuthExchangeError(
        error instanceof Error ? error.message : 'Token exchange failed.',
        'network_error',
        null,
      ),
    );
  }

  if (!response.ok) {
    const failure = new CloudOAuthExchangeError(
      await readErrorResponse(response),
      'http_error',
      response.status,
    );
    // Server errors are the service's; 4xx, including 429, stay defects.
    throw response.status >= 500
      ? classifyError(failure, 'external.service_unavailable')
      : failure;
  }

  try {
    const payload: unknown = await response.json();
    return parseDesktopOAuthTokenResponse(payload);
  } catch (error) {
    throw new CloudOAuthExchangeError(
      error instanceof Error ? error.message : 'Token response was invalid.',
      'invalid_response',
      response.status,
    );
  }
}

function normalizeProviderError(error: string): CloudOAuthProviderError {
  switch (error) {
    case 'access_denied':
    case 'invalid_request':
    case 'invalid_scope':
    case 'server_error':
    case 'temporarily_unavailable':
    case 'unauthorized_client':
    case 'unsupported_response_type':
      return error;
    default:
      return 'other';
  }
}

function buildAuthorizeUrl(input: {
  baseUrl: string;
  state: string;
  codeChallenge: string;
  redirectUri: string;
  clientName: string;
  clientDeviceId: string;
  clientVersion: string | null;
  clientHostname: string | null;
  guestLinkTicket: string | null;
}): string {
  const authorizeUrl = new URL('/desktop-auth', input.baseUrl);
  authorizeUrl.searchParams.set('state', input.state);
  authorizeUrl.searchParams.set('code_challenge', input.codeChallenge);
  authorizeUrl.searchParams.set('code_challenge_method', 'S256');
  authorizeUrl.searchParams.set('redirect_uri', input.redirectUri);
  authorizeUrl.searchParams.set('client_name', input.clientName);
  authorizeUrl.searchParams.set('client_device_id', input.clientDeviceId);
  if (input.clientVersion) {
    authorizeUrl.searchParams.set('client_version', input.clientVersion);
  }
  if (input.clientHostname) {
    authorizeUrl.searchParams.set('client_hostname', input.clientHostname);
  }
  // CAN-934: when signing in from a guest session, ride the single-use link
  // ticket through the authorize flow so the token exchange merges the guest's
  // data into the real user. The web desktop-auth panel forwards this camelCase
  // into the authorize POST body.
  if (input.guestLinkTicket) {
    authorizeUrl.searchParams.set('guest_link_ticket', input.guestLinkTicket);
  }
  return authorizeUrl.toString();
}

function isValidCallbackRequest(input: {
  requestUrl: URL;
  hostHeader: string | undefined;
  port: number;
}): boolean {
  const expectedPort = String(input.port);
  return (
    input.requestUrl.protocol === 'http:' &&
    input.requestUrl.hostname === '127.0.0.1' &&
    input.requestUrl.port === expectedPort &&
    input.requestUrl.pathname === CALLBACK_PATH &&
    input.hostHeader === `127.0.0.1:${expectedPort}`
  );
}

export async function getDesktopOAuthClientDeviceId(): Promise<string> {
  return await getInstallId();
}

/**
 * Monotonic id for each login start. Setting up a login is asynchronous
 * (`getDesktopOAuthClientDeviceId()`), so two concurrent callers could both
 * complete setup and both register — leaving the earlier one's loopback server
 * orphaned for the full `LOGIN_TIMEOUT_MS` and unreachable by
 * `cancelCanopyCloudOAuthLogin()`. Each login captures its generation and
 * refuses to register once a newer start has superseded it. The renderer
 * guards are per-component (`CanopyCloudAccountSection`, `SidebarAccountMenu`,
 * App Advisor dispatch) and do not serialize each other, so this has to hold
 * here.
 */
let startGeneration = 0;
let cancelledGeneration = 0;

/**
 * Serializes the commit phase across logins. Cancelling a login that is
 * already writing its credential is a documented no-op, so without this a
 * replacement could issue a second unsynchronized `writeFile()` against the
 * same account path, leaving a timing-dependent credential. This guards only
 * the write — not login setup — so a login parked waiting for the user in the
 * browser never blocks a replacement.
 *
 * The account store serializes each individual save and clear, but it does not
 * make callers' wider read/network/write sequences transactional or replace
 * the credential file atomically. This OAuth-specific queue remains useful
 * because it abandons cancelled or replaced logins before they reach the
 * shared store queue, preserving login-generation semantics.
 */
let commitMutex: Promise<unknown> = Promise.resolve();

/**
 * Preserves the account commit order for org-policy application without
 * holding either the commit queue or the browser success response open. Each
 * apply is enqueued while its login still owns the commit slot, so a slower
 * superseded account can never finish after the newer account and restore its
 * stale policy globally.
 */
let enforcedSettingsMutex: Promise<void> = Promise.resolve();

/**
 * How long a login may wait for a *previous* login's commit before giving up.
 *
 * Only the wait for the slot is bounded — never the write itself. A deadline
 * around the write would be unsafe for the reason round 4 removed
 * `commitWithDeadline`: `Promise.race` cannot cancel its loser, so an orphaned
 * write can land after the login was told it failed and resurrect a credential.
 * Abandoning a *queued* commit has no such hazard, because the queued work
 * never starts.
 *
 * Without this bound, a hung `safeStorage.encryptString`/`writeFile` would park
 * every subsequent sign-in for the lifetime of the process — and because each
 * parked handler holds its callback response open, their `closeServer()` calls
 * would never complete either.
 */
const COMMIT_QUEUE_TIMEOUT_MS = 30_000;

class CommitQueueTimeoutError extends Error {
  constructor() {
    super('Timed out waiting for a previous login to finish saving.');
    this.name = 'CommitQueueTimeoutError';
  }
}

/**
 * Runs `work` with the commit mutex held.
 *
 * Waiting for the slot is bounded by `COMMIT_QUEUE_TIMEOUT_MS` and aborted
 * eagerly by `abandonSignal`, so a cancelled or replaced login parked behind
 * another commit settles immediately instead of being held hostage by a write
 * it has nothing to do with. In both cases `work` never runs, so nothing is
 * written for a login that gave up. Once `work` starts, neither bound applies.
 */
function runExclusiveCommit<T>(
  work: () => Promise<T>,
  options?: { abandonSignal?: AbortSignal },
): Promise<T> {
  const abandonSignal = options?.abandonSignal;
  let abandoned = false;
  let acquired = false;
  let releaseWaiters: (() => void) | undefined;

  const run = async (): Promise<T> => {
    // We hold the slot: stop bounding, and let the waiter-side listeners go.
    acquired = true;
    releaseWaiters?.();
    if (abandoned) {
      // The caller already settled via timeout/abort. Advance the chain
      // without writing anything.
      throw new CommitQueueTimeoutError();
    }
    return work();
  };

  const next = commitMutex.then(run, run);
  commitMutex = next.then(
    () => undefined,
    () => undefined,
  );

  return new Promise<T>((resolve, reject) => {
    const giveUp = (error: Error): void => {
      if (acquired || abandoned) {
        return;
      }
      abandoned = true;
      cleanup();
      reject(error);
    };
    const onAbort = (): void => giveUp(new LoginAbandonedError());
    const timer = setTimeout(
      () => giveUp(new CommitQueueTimeoutError()),
      COMMIT_QUEUE_TIMEOUT_MS,
    );
    function cleanup(): void {
      clearTimeout(timer);
      abandonSignal?.removeEventListener('abort', onAbort);
    }
    releaseWaiters = cleanup;

    if (abandonSignal?.aborted) {
      giveUp(new LoginAbandonedError());
      return;
    }
    abandonSignal?.addEventListener('abort', onAbort);

    next.then(
      (value) => {
        cleanup();
        if (!abandoned) {
          resolve(value);
        }
      },
      (error: unknown) => {
        cleanup();
        if (!abandoned) {
          reject(
            error instanceof Error
              ? error
              : new Error('Failed to save the signed-in account.'),
          );
        }
      },
    );
  });
}

export function cancelCanopyCloudOAuthLogin(): void {
  // Also cancels a login still in setup, which is not yet registered and so
  // would otherwise go on to open a browser after the user cancelled.
  cancelledGeneration = startGeneration;
  dropPendingTwoFactor();
  pendingLogin?.cancel('cancelled');
}

/**
 * Starts a browser sign-in (CAN-10018). With `provider`, the desktop
 * registers an in-app flow and the browser goes straight to that identity
 * provider; without it, the legacy website consent flow runs, which every
 * server supports.
 */
export function startCanopyCloudSignIn(options: {
  guestLinkTicket?: string | null;
  provider?: DesktopSignInProviderId;
}): Promise<CanopyCloudLoginOutcome> {
  const generation = ++startGeneration;
  // Cancel whatever is registered right now. A login still in setup is handled
  // by the generation check instead, since it has nothing to cancel yet.
  pendingLogin?.cancel('replaced');
  dropPendingTwoFactor();
  return runCanopyCloudOAuthLogin(generation, options);
}

async function runCanopyCloudOAuthLogin(
  generation: number,
  options: {
    guestLinkTicket?: string | null;
    provider?: DesktopSignInProviderId;
  },
): Promise<CanopyCloudLoginOutcome> {
  const guestLinkTicket = options.guestLinkTicket ?? null;
  const provider = options.provider ?? null;
  const method: CloudOAuthMethod = provider ?? 'browser';
  const baseUrl = getCanopyCloudBaseUrl();
  const state = randomBytes(32).toString('base64url');
  const correlationId = createHash('sha256')
    .update(state)
    .digest('hex')
    .slice(0, 16);
  const startedAtMs = Date.now();
  let currentStage: CloudOAuthDiagnosticStage = 'start';
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createPkceChallenge(codeVerifier);
  const clientName = `${BRAND.displayName} Desktop`;
  const clientDeviceId = await getDesktopOAuthClientDeviceId();

  // Setup is asynchronous, so a newer start (or a cancel) may have landed while
  // we were resolving the device id. Bail out before binding a port and opening
  // a browser: registering now would orphan whichever login lost, leaving its
  // loopback server open and unreachable by `cancelCanopyCloudOAuthLogin()`.
  if (generation !== startGeneration) {
    recordOAuthDiagnostic({
      kind: 'cloud_oauth_login_failed',
      stage: currentStage,
      outcome: 'replaced',
      startedAtMs,
      correlationId,
      clientDeviceId,
      method,
    });
    throw new OAuthLoginEndedError('replaced');
  }
  if (generation <= cancelledGeneration) {
    recordOAuthDiagnostic({
      kind: 'cloud_oauth_login_failed',
      stage: currentStage,
      outcome: 'cancelled',
      startedAtMs,
      correlationId,
      clientDeviceId,
      method,
    });
    throw new OAuthLoginEndedError('cancelled');
  }

  const clientVersion = app?.getVersion?.() ?? null;
  const clientHostname = os.hostname() || null;
  const controller = new AbortController();

  let timeoutId: NodeJS.Timeout | undefined;
  let settled = false;
  /**
   * Set once the callback handler starts writing the account to disk. That
   * write and the enforced-settings pass cannot be un-done (`AbortController`
   * only reaches the token-exchange `fetch`), so the commit is the login's
   * point of no return: a cancel, replacement, or timeout arriving afterwards
   * must not reject a login whose credential is already being persisted, or
   * the desktop would report failure for an account it just saved.
   */
  let committing = false;
  /**
   * Set synchronously by the first callback request that passes validation,
   * before any `await`, so exactly one request can drive the exchange/commit.
   */
  let handling = false;
  let server: Server | null = null;
  let currentPending: PendingLogin | null = null;
  let redirectUri = '';
  let boundLoopbackPort: number | undefined;
  let terminalDiagnosticRecorded = false;
  let callbackRejectionDiagnosticRecorded = false;
  /**
   * Set once the commit succeeds, so a late throw in the response path can
   * still resolve the login it already persisted instead of hanging.
   */
  let committedLogin: CanopyCloudLoginOutcome | null = null;
  /** The registered in-app flow, for best-effort server-side cancel. */
  let directFlowId: string | null = null;
  /**
   * The in-flight org-enforced-settings apply, awaited before this function
   * returns so the IPC resolves strictly after it. Defaults to an already
   * resolved promise for the paths that never reach a commit. See
   * `applyEnforcedSettingsDetached`.
   */
  let enforcedSettingsApplied: Promise<void> = Promise.resolve();

  const loginPromise = new Promise<CanopyCloudLoginOutcome>(
    (resolve, reject) => {
      const finish = (
        error: Error | null,
        result?: CanopyCloudLoginOutcome,
      ): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
        if (error) {
          reject(error);
        } else if (result) {
          resolve(result);
        } else {
          reject(new Error('OAuth login failed.'));
        }
      };

      const recordTerminalDiagnostic = (
        outcome: CloudOAuthDiagnosticOutcome,
        loopbackPortOverride?: number,
        details?: {
          failureClass?: CloudOAuthFailureClass;
          httpStatus?: number | null;
          providerError?: CloudOAuthProviderError;
          refusal?: DesktopSignInErrorCode;
        },
      ): void => {
        if (terminalDiagnosticRecorded) {
          return;
        }
        terminalDiagnosticRecorded = true;
        recordOAuthDiagnostic({
          kind: 'cloud_oauth_login_failed',
          stage: currentStage,
          outcome,
          failureClass: details?.failureClass,
          httpStatus: details?.httpStatus,
          providerError: details?.providerError,
          refusal: details?.refusal,
          startedAtMs,
          correlationId,
          loopbackPort: loopbackPortOverride ?? boundLoopbackPort,
          clientDeviceId,
          method,
        });
      };

      /**
       * Abandon the login from outside the callback handler (cancel, replace,
       * timeout). Ignored once the commit phase has begun.
       */
      const abandon = (
        error: Error,
        outcome: CloudOAuthDiagnosticOutcome,
      ): void => {
        if (committing || settled) {
          return;
        }
        recordTerminalDiagnostic(outcome);
        finish(error);
      };

      server = createServer((request, response) => {
        void (async (): Promise<void> => {
          try {
            const address = server?.address();
            if (!address || typeof address === 'string') {
              throw new Error('OAuth callback server is unavailable.');
            }
            const requestUrl = new URL(
              request.url ?? '/',
              `http://127.0.0.1:${String(address.port)}`,
            );
            if (
              !isValidCallbackRequest({
                requestUrl,
                hostHeader: request.headers.host,
                port: address.port,
              })
            ) {
              if (!callbackRejectionDiagnosticRecorded) {
                callbackRejectionDiagnosticRecorded = true;
                recordOAuthDiagnostic({
                  kind: 'cloud_oauth_callback_rejected',
                  stage: 'callback_rejected',
                  reason: 'invalid_request_identity',
                  startedAtMs,
                  correlationId,
                  loopbackPort: address.port,
                  clientDeviceId,
                  method,
                });
              }
              response.writeHead(404, NOT_FOUND_HEADERS);
              response.end('Not found');
              return;
            }

            // `finish()` is idempotent, but this handler body is not: it
            // exchanges the code and writes the account. A browser prefetch, a
            // reload, or a keep-alive socket delivering a second callback would
            // otherwise re-run the whole sequence and save the account twice.
            //
            // The claim below is set synchronously, before the first `await`,
            // so exactly one handler can ever get past this point. Guarding on
            // `committing` alone was not enough: it is only set *after* the
            // token exchange, leaving the whole exchange window unclaimed.
            if (settled) {
              writeAlreadyFinishedPage(response);
              return;
            }
            if (handling) {
              writeSignInInProgressPage(response);
              return;
            }
            handling = true;
            currentStage = 'callback_received';

            recordOAuthDiagnostic({
              kind: 'cloud_oauth_login_stage',
              stage: currentStage,
              startedAtMs,
              correlationId,
              loopbackPort: address.port,
              clientDeviceId,
              method,
            });

            const error = requestUrl.searchParams.get('error');
            const code = requestUrl.searchParams.get('code');
            const returnedState = requestUrl.searchParams.get('state');
            if (returnedState !== state) {
              recordTerminalDiagnostic('state_mismatch', address.port);
              writeErrorPage(
                response,
                `This login link doesn't match the request from your desktop app.`,
              );
              finish(new Error('OAuth callback state did not match.'));
              return;
            }
            if (provider) {
              // In-app flow (CAN-10018): the server answers with a second-
              // factor challenge or a closed refusal code instead of the
              // consent page's free-form provider errors.
              const challenge = requestUrl.searchParams.get(
                'two_factor_challenge',
              );
              if (challenge && !error && !code) {
                pendingTwoFactor = {
                  challenge,
                  codeVerifier,
                  redirectUri,
                  correlationId,
                  clientName,
                  clientDeviceId,
                  clientVersion,
                  clientHostname,
                  method,
                  startedAtMs,
                  expiresAtMs: Date.now() + TWO_FACTOR_PENDING_TTL_MS,
                };
                currentStage = 'two_factor_required';
                recordOAuthDiagnostic({
                  kind: 'cloud_oauth_login_stage',
                  stage: currentStage,
                  startedAtMs,
                  correlationId,
                  loopbackPort: address.port,
                  clientDeviceId,
                  method,
                });
                try {
                  writeTwoFactorPage(response);
                  focusMainWindow({ steal: !isE2eBuild() });
                } catch {
                  if (!response.writableEnded) response.end();
                }
                finish(null, { outcome: 'two_factor_required' });
                return;
              }
              if (error) {
                const refusal = normalizeDesktopSignInErrorCode(error);
                recordTerminalDiagnostic('refused', address.port, { refusal });
                writeRefusedPage(response, refusal);
                focusMainWindow({ steal: !isE2eBuild() });
                finish(null, { outcome: 'refused', error: refusal });
                return;
              }
            }
            if (error) {
              recordTerminalDiagnostic('provider_error', address.port, {
                providerError: normalizeProviderError(error),
              });
              writeErrorPage(response, error);
              finish(new Error(error));
              return;
            }
            if (!code) {
              recordTerminalDiagnostic('missing_code', address.port);
              writeErrorPage(response, 'The login response was incomplete.');
              finish(new Error('OAuth callback is missing code.'));
              return;
            }

            let tokenResponse: DesktopOAuthTokenResponse;
            currentStage = 'exchange';
            try {
              tokenResponse = await exchangeCode({
                baseUrl,
                code,
                codeVerifier,
                redirectUri,
                clientName,
                clientDeviceId,
                clientVersion,
                clientHostname,
                correlationId,
                signal: controller.signal,
              });
            } catch (exchangeError) {
              if (!settled) {
                recordTerminalDiagnostic('exchange_failed', address.port, {
                  failureClass:
                    exchangeError instanceof CloudOAuthExchangeError
                      ? exchangeError.failureClass
                      : 'invalid_response',
                  httpStatus:
                    exchangeError instanceof CloudOAuthExchangeError
                      ? exchangeError.httpStatus
                      : null,
                });
              }
              throw exchangeError;
            }
            // The exchange can take a while, so the user may have cancelled (or
            // a replacement login may have started) in the meantime. Bail out
            // before the commit rather than saving a credential and applying
            // org-enforced settings for a sign-in that was abandoned.
            if (settled) {
              writeErrorPage(response, 'This login was already cancelled.');
              return;
            }

            // Persist before claiming success: the browser must not show
            // "Desktop connected" (and the window must not jump forward) for a
            // login that fails to save locally. From here the login is past its
            // point of no return, so `abandon()` stops rejecting it.
            let completedLogin: CanopyCloudOAuthLoginResult;
            currentStage = 'persist';
            try {
              completedLogin = await runExclusiveCommit(
                async () => {
                  // The point of no return is here, not before the mutex. While
                  // this login was queued behind another commit it had written
                  // nothing, so a cancel or replacement arriving in that window
                  // must still be honored rather than persisting a credential
                  // the user backed out of.
                  if (settled || generation <= cancelledGeneration) {
                    throw new LoginAbandonedError();
                  }
                  committing = true;
                  const persisted = await persistCompletedLogin(tokenResponse);
                  // Enqueue while this login still owns the commit slot. The
                  // work itself remains detached, so the next credential write
                  // and this request's browser success page are not gated on a
                  // potentially network-backed policy apply.
                  enforcedSettingsApplied = applyEnforcedSettingsDetached(
                    persisted.account,
                  );
                  return persisted;
                },
                // Lets a cancel/replace arriving while this login is still
                // queued settle it immediately, rather than waiting out a
                // previous login's write before it can answer the browser.
                { abandonSignal: controller.signal },
              );
            } catch (persistError) {
              committing = false;
              if (persistError instanceof LoginAbandonedError) {
                // `finish()` already ran via the cancel/replace path.
                writeErrorPage(response, 'This login was already cancelled.');
                return;
              }
              if (persistError instanceof CommitQueueTimeoutError) {
                recordTerminalDiagnostic('commit_queue_timeout', address.port);
                writeErrorPage(
                  response,
                  `${BRAND.displayName} Desktop is still finishing a previous login. Please try again.`,
                );
                finish(persistError);
                return;
              }
              recordTerminalDiagnostic('persist_failed', address.port);
              writeErrorPage(
                response,
                `${BRAND.displayName} Desktop couldn't save your account.`,
              );
              finish(
                persistError instanceof Error
                  ? persistError
                  : new Error('Failed to save the signed-in account.'),
              );
              return;
            }

            // Everything below runs after the point of no return, so nothing
            // here may reject the login: the credential is already on disk.
            //
            // Started here but awaited in `runCanopyCloudOAuthLogin`: the
            // browser response is not gated on it, while the IPC still resolves
            // strictly after it. See `applyEnforcedSettingsDetached`.
            committedLogin = { outcome: 'signed_in', ...completedLogin };
            try {
              writeSuccessPage(response, tokenResponse.account.name);
              focusMainWindow({ steal: !isE2eBuild() });
            } catch {
              // Rendering the page and raising the window are both best-effort
              // and must not fail a login that has already committed. Still
              // close the request out: `writeSuccessPage` is the likelier
              // thrower of the two, and an open socket both spins the browser
              // tab and stalls `closeServer()` in the outer `finally`.
              if (!response.writableEnded) {
                response.end();
              }
            }
            currentStage = 'success';
            recordOAuthDiagnostic({
              kind: 'cloud_oauth_login_stage',
              stage: currentStage,
              startedAtMs,
              correlationId,
              loopbackPort: address.port,
              clientDeviceId,
              method,
            });
            finish(null, { outcome: 'signed_in', ...completedLogin });
          } catch (error) {
            if (committing) {
              // A committed login must not be rejected by a late failure in
              // the response path; `finish()` below would otherwise reject a
              // sign-in whose credential is already saved. Still close the
              // request out, or the browser tab spins forever.
              if (!response.writableEnded) {
                response.end();
              }
              // Resolve with the account that was already committed. Because
              // `abandon()` is suppressed while `committing`, returning without
              // settling would leave `loginPromise` pending forever and hang
              // the IPC — a permanent hang in place of a degraded success.
              if (committedLogin) {
                finish(null, committedLogin);
              } else {
                finish(
                  error instanceof Error
                    ? error
                    : new Error('OAuth login failed after its commit.'),
                );
              }
              return;
            }
            recordTerminalDiagnostic('callback_failed');
            writeErrorPage(
              response,
              `We couldn't finish the handshake with ${BRAND.displayName}.`,
            );
            finish(
              error instanceof Error
                ? error
                : new Error('OAuth token exchange failed.'),
            );
          }
        })();
      });

      server.on('error', (error) => abandon(error, 'listener_failed'));
      // Remote Control never tunnels to the callback (CAN-7679).
      reserveServerPort(server);
      server.listen(0, '127.0.0.1', (): void => {
        const address = server?.address();
        if (!address || typeof address === 'string') {
          abandon(
            new Error('OAuth callback server did not bind to a port.'),
            'listener_failed',
          );
          return;
        }

        if (settled || generation <= cancelledGeneration) {
          // Defense in depth: this callback fires in the same turn as
          // `listen()`, but opening a browser for an abandoned login is the
          // exact orphan the generation counter exists to prevent.
          return;
        }

        boundLoopbackPort = address.port;
        redirectUri = `http://127.0.0.1:${String(address.port)}${CALLBACK_PATH}`;
        currentStage = 'start';
        recordOAuthDiagnostic({
          kind: 'cloud_oauth_login_stage',
          stage: currentStage,
          startedAtMs,
          correlationId,
          loopbackPort: address.port,
          clientDeviceId,
          method,
        });
        const openBrowser = (target: string): void => {
          void openExternalGuarded(target).then(
            () => {
              try {
                if (
                  settled ||
                  (currentStage !== 'start' && currentStage !== 'flow_created')
                ) {
                  return;
                }
                currentStage = 'browser_opened';
                recordOAuthDiagnostic({
                  kind: 'cloud_oauth_login_stage',
                  stage: currentStage,
                  startedAtMs,
                  correlationId,
                  loopbackPort: address.port,
                  clientDeviceId,
                  method,
                });
              } catch {
                // Browser-open diagnostics cannot alter a successful open.
              }
            },
            (error: unknown) => {
              abandon(
                classifyError(
                  error instanceof Error
                    ? error
                    : new Error('Failed to open browser for OAuth login.'),
                  'external.browser_unavailable',
                ),
                'browser_open_failed',
              );
            },
          );
        };

        if (!provider) {
          openBrowser(
            buildAuthorizeUrl({
              baseUrl,
              state,
              codeChallenge,
              redirectUri,
              clientName,
              clientDeviceId,
              clientVersion,
              clientHostname,
              guestLinkTicket,
            }),
          );
          return;
        }

        // In-app flow: register the attempt over HTTPS first, so its PKCE
        // challenge, loopback callback and guest ticket are bound server-side
        // before any browser is involved, then open the single-use start link.
        void createDirectFlow({
          baseUrl,
          provider,
          state,
          codeChallenge,
          redirectUri,
          clientName,
          clientDeviceId,
          clientVersion,
          clientHostname,
          guestLinkTicket,
          signal: controller.signal,
        }).then(
          (created) => {
            if (settled) return;
            if ('refusal' in created) {
              recordTerminalDiagnostic('refused', address.port, {
                refusal: created.refusal,
              });
              finish(null, { outcome: 'refused', error: created.refusal });
              return;
            }
            directFlowId = created.flowId;
            currentStage = 'flow_created';
            recordOAuthDiagnostic({
              kind: 'cloud_oauth_login_stage',
              stage: currentStage,
              startedAtMs,
              correlationId,
              loopbackPort: address.port,
              clientDeviceId,
              method,
            });
            openBrowser(created.startUrl);
          },
          (error: unknown) => {
            abandon(
              error instanceof Error
                ? error
                : new Error('Could not start the login.'),
              'flow_create_failed',
            );
          },
        );
      });

      timeoutId = setTimeout(() => {
        abandon(
          classifyError(
            new Error('OAuth login timed out.'),
            'external.sign_in_timed_out',
          ),
          'timeout',
        );
      }, LOGIN_TIMEOUT_MS);

      currentPending = {
        cancel: (reason: string): void => {
          if (committing) {
            // Past the point of no return — the credential is already being
            // written, so let the login finish rather than reporting a failure
            // for an account that will exist on disk.
            return;
          }
          controller.abort();
          abandon(
            new OAuthLoginEndedError(
              reason === 'replaced' ? 'replaced' : 'cancelled',
            ),
            reason === 'replaced' ? 'replaced' : 'cancelled',
          );
        },
      };
      pendingLogin = currentPending;
    },
  );

  let finalOutcome: CanopyCloudLoginOutcome['outcome'] | null = null;
  try {
    // Account persistence already happened inside the callback handler, before
    // the success page was written.
    const result = await loginPromise;
    finalOutcome = result.outcome;
    // The browser response is not gated on policy application, but the desktop
    // must have applied the token's snapshot before returning login success.
    await enforcedSettingsApplied;
    return result;
  } finally {
    if (pendingLogin === currentPending) {
      pendingLogin = null;
    }
    if (server) {
      await closeServer(server);
    }
    // A registered in-app flow that ended any other way (cancel, replace,
    // timeout, failure) is closed server-side too, so its start link stops
    // working at once instead of at expiry. Best effort and proven by the
    // verifier; a completed flow is already spent.
    if (
      directFlowId &&
      finalOutcome !== 'signed_in' &&
      finalOutcome !== 'two_factor_required' &&
      finalOutcome !== 'refused'
    ) {
      void cancelDirectFlow(baseUrl, directFlowId, codeVerifier);
    }
  }
}

function directFlowEndpoint(baseUrl: string, path: string): string {
  return `${baseUrl}/api/v1/desktop-auth/${path}`;
}

/** POSTs a JSON body with a deadline; never follows a redirect. */
async function postDirect(
  baseUrl: string,
  path: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Response> {
  const timeout = AbortSignal.timeout(DIRECT_STEP_TIMEOUT_MS);
  return fetch(directFlowEndpoint(baseUrl, path), {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
}

async function createDirectFlow(input: {
  baseUrl: string;
  provider: DesktopSignInProviderId;
  state: string;
  codeChallenge: string;
  redirectUri: string;
  clientName: string;
  clientDeviceId: string;
  clientVersion: string | null;
  clientHostname: string | null;
  guestLinkTicket: string | null;
  signal: AbortSignal;
}): Promise<
  { startUrl: string; flowId: string } | { refusal: DesktopSignInErrorCode }
> {
  let response: Response;
  try {
    response = await postDirect(
      input.baseUrl,
      'flows',
      {
        provider: input.provider,
        state: input.state,
        codeChallenge: input.codeChallenge,
        codeChallengeMethod: 'S256',
        redirectUri: input.redirectUri,
        clientName: input.clientName,
        clientDeviceId: input.clientDeviceId,
        clientVersion: input.clientVersion,
        clientHostname: input.clientHostname,
        ...(input.guestLinkTicket
          ? { guestLinkTicket: input.guestLinkTicket }
          : {}),
      },
      input.signal,
    );
  } catch (error) {
    throw classifyFetchFailure(
      error,
      new Error(error instanceof Error ? error.message : 'Login start failed.'),
    );
  }
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status >= 500) {
      throw classifyError(
        new Error(`Login start failed (${String(response.status)}).`),
        'external.service_unavailable',
      );
    }
    const error =
      isRecord(payload) && typeof payload.error === 'string'
        ? payload.error
        : '';
    return {
      refusal:
        response.status === 429
          ? 'rate_limited'
          : normalizeDesktopSignInErrorCode(error),
    };
  }
  if (
    !isRecord(payload) ||
    typeof payload.startUrl !== 'string' ||
    typeof payload.flowId !== 'string' ||
    !payload.flowId
  ) {
    throw new Error('Login start response was invalid.');
  }
  // Only ever open this server's own start page: a response that pointed the
  // browser anywhere else would hand the attempt to another origin.
  let startUrl: URL;
  try {
    startUrl = new URL(payload.startUrl);
  } catch {
    throw new Error('Login start response was invalid.');
  }
  if (
    startUrl.origin !== new URL(input.baseUrl).origin ||
    startUrl.pathname !== '/api/v1/desktop-auth/flows/start'
  ) {
    throw new Error('Login start response was invalid.');
  }
  return { startUrl: startUrl.toString(), flowId: payload.flowId };
}

async function cancelDirectFlow(
  baseUrl: string,
  flowId: string,
  codeVerifier: string,
): Promise<void> {
  try {
    await postDirect(baseUrl, 'flows/cancel', { flowId, codeVerifier });
  } catch {
    // Best effort: the flow also expires on its own.
  }
}

/** Requests the in-app account screen sends through desktop main (CAN-10018). */
export type CanopyCloudDirectStepRequest =
  | { method: 'email-sign-in'; email: string; password: string }
  | { method: 'email-sign-up'; email: string; password: string }
  | { method: 'email-verify'; email: string; code: string }
  | { method: 'email-request-reset'; email: string }
  | { method: 'email-reset'; email: string; code: string; password: string };

function refusedFromStep(
  step: DesktopSignInStepResponse,
): CanopyCloudLoginOutcome | null {
  if (!('error' in step)) return null;
  return {
    outcome: 'refused',
    error: step.error,
    ...(step.retryAfterSeconds === undefined
      ? {}
      : { retryAfterSeconds: step.retryAfterSeconds }),
  };
}

async function readStep(
  response: Response,
): Promise<DesktopSignInStepResponse> {
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok && response.status >= 500 && !isRecord(payload)) {
    throw classifyError(
      new Error(`Login step failed (${String(response.status)}).`),
      'external.service_unavailable',
    );
  }
  return parseDesktopSignInStepResponse(payload);
}

/**
 * Exchanges a code returned directly over HTTPS and commits it through the
 * same serialized writer as the loopback flow. The generation captured at the
 * start of this step must still be current when the write begins, so a newer
 * login, a cancel, or a replacement always wins.
 */
async function exchangeAndCommitDirect(input: {
  generation: number;
  baseUrl: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
  clientName: string;
  clientDeviceId: string;
  clientVersion: string | null;
  clientHostname: string | null;
  correlationId: string;
  method: CloudOAuthMethod;
  startedAtMs: number;
  signal: AbortSignal;
}): Promise<CanopyCloudLoginOutcome> {
  let stage: CloudOAuthDiagnosticStage = 'exchange';
  const fail = (
    outcome: CloudOAuthDiagnosticOutcome,
    details?: {
      failureClass?: CloudOAuthFailureClass;
      httpStatus?: number | null;
    },
  ): void =>
    recordOAuthDiagnostic({
      kind: 'cloud_oauth_login_failed',
      stage,
      outcome,
      failureClass: details?.failureClass,
      httpStatus: details?.httpStatus,
      startedAtMs: input.startedAtMs,
      correlationId: input.correlationId,
      clientDeviceId: input.clientDeviceId,
      method: input.method,
    });
  let tokenResponse: DesktopOAuthTokenResponse;
  try {
    tokenResponse = await exchangeCode({
      baseUrl: input.baseUrl,
      code: input.code,
      codeVerifier: input.codeVerifier,
      redirectUri: input.redirectUri,
      clientName: input.clientName,
      clientDeviceId: input.clientDeviceId,
      clientVersion: input.clientVersion,
      clientHostname: input.clientHostname,
      correlationId: input.correlationId,
      signal: input.signal,
    });
  } catch (error) {
    if (input.signal.aborted) {
      fail('cancelled');
      throw abandonedError(input.generation);
    }
    fail('exchange_failed', {
      failureClass:
        error instanceof CloudOAuthExchangeError
          ? error.failureClass
          : 'invalid_response',
      httpStatus:
        error instanceof CloudOAuthExchangeError ? error.httpStatus : null,
    });
    throw error;
  }
  stage = 'persist';
  let enforced: Promise<void> = Promise.resolve();
  let persisted: CanopyCloudOAuthLoginResult;
  try {
    persisted = await runExclusiveCommit(
      async () => {
        if (
          input.generation !== startGeneration ||
          input.generation <= cancelledGeneration
        ) {
          throw new LoginAbandonedError();
        }
        const saved = await persistCompletedLogin(tokenResponse);
        enforced = applyEnforcedSettingsDetached(saved.account);
        return saved;
      },
      { abandonSignal: input.signal },
    );
  } catch (error) {
    if (error instanceof LoginAbandonedError) {
      fail('cancelled');
      throw abandonedError(input.generation);
    }
    fail(
      error instanceof CommitQueueTimeoutError
        ? 'commit_queue_timeout'
        : 'persist_failed',
    );
    throw error;
  }
  await enforced;
  recordOAuthDiagnostic({
    kind: 'cloud_oauth_login_stage',
    stage: 'success',
    startedAtMs: input.startedAtMs,
    correlationId: input.correlationId,
    clientDeviceId: input.clientDeviceId,
    method: input.method,
  });
  return { outcome: 'signed_in', ...persisted };
}

/** A cancelled or superseded direct step ends silently, like the loopback. */
function abandonedError(generation: number): OAuthLoginEndedError {
  return new OAuthLoginEndedError(
    generation !== startGeneration ? 'replaced' : 'cancelled',
  );
}

/**
 * Registers a direct step as the current login: it supersedes any browser
 * login or pending second factor, and a cancel aborts it until its commit.
 */
function beginDirectStep(): {
  generation: number;
  controller: AbortController;
  release: () => void;
} {
  const generation = ++startGeneration;
  pendingLogin?.cancel('replaced');
  const controller = new AbortController();
  const pending: PendingLogin = {
    cancel: () => controller.abort(),
  };
  pendingLogin = pending;
  return {
    generation,
    controller,
    release: () => {
      if (pendingLogin === pending) pendingLogin = null;
    },
  };
}

/**
 * Runs one in-app email step (CAN-10018). Only `email-sign-in` can sign in;
 * its code is exchanged and committed here, and a second factor leaves a
 * pending challenge in this module. The password crosses into main only for
 * this request and is never stored.
 */
export async function runCanopyCloudDirectStep(
  request: CanopyCloudDirectStepRequest,
  options: { guestLinkTicket?: string | null } = {},
): Promise<CanopyCloudLoginOutcome> {
  const baseUrl = getCanopyCloudBaseUrl();
  if (request.method !== 'email-sign-in') {
    const path =
      request.method === 'email-sign-up'
        ? 'email/sign-up'
        : request.method === 'email-verify'
          ? 'email/verify'
          : request.method === 'email-request-reset'
            ? 'email/request-reset'
            : 'email/reset-password';
    const body: Record<string, unknown> =
      request.method === 'email-sign-up'
        ? { email: request.email, password: request.password }
        : request.method === 'email-verify'
          ? { email: request.email, otp: request.code }
          : request.method === 'email-request-reset'
            ? { email: request.email }
            : {
                email: request.email,
                otp: request.code,
                password: request.password,
              };
    let response: Response;
    try {
      response = await postDirect(baseUrl, path, body);
    } catch (error) {
      throw classifyFetchFailure(
        error,
        new Error(
          error instanceof Error ? error.message : 'Login step failed.',
        ),
      );
    }
    const step = await readStep(response);
    const refused = refusedFromStep(step);
    if (refused) return refused;
    if ('result' in step && step.result === 'verification_required') {
      return { outcome: 'verification_required' };
    }
    return { outcome: 'ok' };
  }

  const startedAtMs = Date.now();
  const { generation, controller, release } = beginDirectStep();
  dropPendingTwoFactor();
  const state = randomBytes(32).toString('base64url');
  const correlationId = createHash('sha256')
    .update(state)
    .digest('hex')
    .slice(0, 16);
  const codeVerifier = randomBytes(32).toString('base64url');
  const clientName = `${BRAND.displayName} Desktop`;
  const clientVersion = app?.getVersion?.() ?? null;
  const clientHostname = os.hostname() || null;
  try {
    const clientDeviceId = await getDesktopOAuthClientDeviceId();
    recordOAuthDiagnostic({
      kind: 'cloud_oauth_login_stage',
      stage: 'direct_step',
      startedAtMs,
      correlationId,
      clientDeviceId,
      method: 'email',
    });
    let response: Response;
    try {
      response = await postDirect(
        baseUrl,
        'email/sign-in',
        {
          email: request.email,
          password: request.password,
          codeChallenge: createPkceChallenge(codeVerifier),
          codeChallengeMethod: 'S256',
          state,
          clientName,
          clientDeviceId,
          clientVersion,
          clientHostname,
          ...(options.guestLinkTicket
            ? { guestLinkTicket: options.guestLinkTicket }
            : {}),
        },
        // Not tied to the cancel signal: a challenge the server already issued
        // must stay readable so an abandoned step can cancel it. The abort is
        // checked once the answer is read.
        undefined,
      );
    } catch (error) {
      if (controller.signal.aborted) throw abandonedError(generation);
      throw classifyFetchFailure(
        error,
        new Error(error instanceof Error ? error.message : 'Login failed.'),
      );
    }
    const step = await readStep(response);
    if (controller.signal.aborted) {
      if ('result' in step && step.result === 'two_factor_required') {
        void postDirect(baseUrl, 'flows/cancel', {
          challenge: step.challenge,
          codeVerifier,
        }).catch(() => undefined);
      }
      throw abandonedError(generation);
    }
    const refused = refusedFromStep(step);
    if (refused) {
      recordOAuthDiagnostic({
        kind: 'cloud_oauth_login_failed',
        stage: 'direct_step',
        outcome: 'refused',
        refusal: 'error' in step ? step.error : undefined,
        startedAtMs,
        correlationId,
        clientDeviceId,
        method: 'email',
      });
      return refused;
    }
    if (!('result' in step)) return { outcome: 'refused', error: 'failed' };
    if (step.result === 'verification_required') {
      return { outcome: 'verification_required' };
    }
    if (step.result === 'two_factor_required') {
      if (generation !== startGeneration || generation <= cancelledGeneration) {
        // The server is already holding a challenge for this abandoned step;
        // end it now rather than at its expiry.
        void postDirect(baseUrl, 'flows/cancel', {
          challenge: step.challenge,
          codeVerifier,
        }).catch(() => undefined);
        throw abandonedError(generation);
      }
      pendingTwoFactor = {
        challenge: step.challenge,
        codeVerifier,
        redirectUri: DESKTOP_DIRECT_REDIRECT_URI,
        correlationId,
        clientName,
        clientDeviceId,
        clientVersion,
        clientHostname,
        method: 'email',
        startedAtMs,
        expiresAtMs: Date.now() + TWO_FACTOR_PENDING_TTL_MS,
      };
      recordOAuthDiagnostic({
        kind: 'cloud_oauth_login_stage',
        stage: 'two_factor_required',
        startedAtMs,
        correlationId,
        clientDeviceId,
        method: 'email',
      });
      return { outcome: 'two_factor_required' };
    }
    if (step.result !== 'code') return { outcome: 'refused', error: 'failed' };
    return await exchangeAndCommitDirect({
      generation,
      baseUrl,
      code: step.code,
      codeVerifier,
      redirectUri: DESKTOP_DIRECT_REDIRECT_URI,
      clientName,
      clientDeviceId,
      clientVersion,
      clientHostname,
      correlationId,
      method: 'email',
      startedAtMs,
      signal: controller.signal,
    });
  } finally {
    release();
  }
}

/**
 * Redeems the pending second-factor challenge with the code the person typed
 * (CAN-10018). A wrong code keeps the challenge for another try; anything
 * that ends the challenge (expiry, a used or cancelled challenge) clears it.
 */
export async function completeCanopyCloudTwoFactor(
  code: string,
): Promise<CanopyCloudLoginOutcome> {
  if (!hasPendingCanopyCloudTwoFactor() || !pendingTwoFactor) {
    return { outcome: 'refused', error: 'flow_expired' };
  }
  const pending = pendingTwoFactor;
  const baseUrl = getCanopyCloudBaseUrl();
  const { generation, controller, release } = beginDirectStep();
  try {
    let response: Response;
    try {
      response = await postDirect(
        baseUrl,
        'two-factor',
        {
          challenge: pending.challenge,
          code,
          codeVerifier: pending.codeVerifier,
        },
        // Not tied to the cancel signal, as for email sign-in: the server may
        // spend the challenge either way, so the answer is always read and
        // the abort checked afterwards.
        undefined,
      );
    } catch (error) {
      if (controller.signal.aborted) throw abandonedError(generation);
      throw classifyFetchFailure(
        error,
        new Error(error instanceof Error ? error.message : 'Login failed.'),
      );
    }
    const step = await readStep(response);
    // Settle the challenge before honoring an abort: a code means the server
    // spent it, and any refusal but a wrong code or a rate limit ends it, so
    // a later attempt must not reuse it either way.
    const challengeSpent =
      'error' in step
        ? step.error !== 'invalid_code' && step.error !== 'rate_limited'
        : step.result === 'code';
    if (challengeSpent && pendingTwoFactor === pending) {
      pendingTwoFactor = null;
    }
    if (controller.signal.aborted) throw abandonedError(generation);
    if ('error' in step) {
      recordOAuthDiagnostic({
        kind: 'cloud_oauth_login_failed',
        stage: 'two_factor_required',
        outcome: 'refused',
        refusal: step.error,
        startedAtMs: pending.startedAtMs,
        correlationId: pending.correlationId,
        clientDeviceId: pending.clientDeviceId,
        method: pending.method,
      });
      return refusedFromStep(step) ?? { outcome: 'refused', error: 'failed' };
    }
    if (step.result !== 'code') {
      return { outcome: 'refused', error: 'failed' };
    }
    return await exchangeAndCommitDirect({
      generation,
      baseUrl,
      code: step.code,
      codeVerifier: pending.codeVerifier,
      redirectUri: pending.redirectUri,
      clientName: pending.clientName,
      clientDeviceId: pending.clientDeviceId,
      clientVersion: pending.clientVersion,
      clientHostname: pending.clientHostname,
      correlationId: pending.correlationId,
      method: pending.method,
      startedAtMs: pending.startedAtMs,
      signal: controller.signal,
    });
  } finally {
    release();
  }
}

/**
 * What the connected server offers the in-app account screen (CAN-10018).
 * `legacy` covers older or self-hosted servers without the capability, and
 * an unreachable server, which then gets today's browser login.
 */
export type CanopyCloudSignInMethods =
  | { kind: 'direct'; options: DesktopSignInOptions }
  | { kind: 'legacy' };

export async function fetchCanopyCloudSignInMethods(): Promise<CanopyCloudSignInMethods> {
  const baseUrl = getCanopyCloudBaseUrl();
  // A server without the account screen answers with a client error, and
  // that answer is final. No answer (a network blip or timeout) or a server
  // error (a proxy during a deploy) is tried once more before falling back,
  // so a transient failure doesn't hide the account screen.
  for (let attempt = 1; ; attempt += 1) {
    let response: Response;
    try {
      response = await fetch(directFlowEndpoint(baseUrl, 'options'), {
        headers: { Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(DIRECT_STEP_TIMEOUT_MS / 3),
      });
    } catch {
      if (attempt < 2) continue;
      return { kind: 'legacy' };
    }
    if (response.status >= 500 && attempt < 2) continue;
    if (!response.ok) return { kind: 'legacy' };
    const options = parseDesktopSignInOptions(
      await response.json().catch(() => null),
    );
    return options ? { kind: 'direct', options } : { kind: 'legacy' };
  }
}

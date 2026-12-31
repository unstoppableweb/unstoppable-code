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
  type DesktopSignInErrorCode,
  type DesktopSignInOptions,
  type DesktopSignInProviderId,
} from '@canopy/protocol/canopy-server/desktop-sign-in';
import type {
  CanopyJsonValue,
  CoreCloudAccountSignInStepParams,
  CoreCloudAccountSignInStepResult,
} from '@canopy/protocol/canopy-core';
import {
  DaemonCloudSignInUnavailableError,
  runCloudSignInStepInDaemon,
} from './daemon-cloud-sign-in-route';

const CALLBACK_PATH = '/desktop-connect';
const LOGIN_TIMEOUT_MS = 10 * 60_000;
const CALLBACK_DRAIN_TIMEOUT_MS = 250;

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
  orgBillingStates: CanopyOrgBillingState[];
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

const DIRECT_STEP_TIMEOUT_MS = 30_000;
const TWO_FACTOR_PENDING_TTL_MS = 5 * 60_000;

interface PendingTwoFactor {
  challengeId: string;
  correlationId: string;
  clientDeviceId: string;
  method: CloudOAuthMethod;
  startedAtMs: number;
  expiresAtMs: number;
}

let pendingTwoFactor: PendingTwoFactor | null = null;

function dropPendingTwoFactor(): void {
  const pending = pendingTwoFactor;
  pendingTwoFactor = null;
  if (!pending) return;
  void runCloudSignInStepInDaemon({
    action: 'two-factor.cancel',
    challengeId: pending.challengeId,
  }).catch(() => undefined);
}

type SignInStepResult = CoreCloudAccountSignInStepResult;
type SignInRequestFailure = Extract<
  SignInStepResult,
  { outcome: 'request_failed' }
>;

function signInClient(
  clientDeviceId: string,
): Extract<
  CoreCloudAccountSignInStepParams,
  { action: 'browser.begin' }
>['client'] {
  return {
    name: `${BRAND.displayName} Desktop`,
    deviceId: clientDeviceId,
    version: app?.getVersion?.() || null,
    hostname: os.hostname() || null,
  };
}

function rebuildTransportFailure(
  chain: SignInRequestFailure['transport'],
): unknown {
  let cause: unknown;
  for (const link of [...(chain ?? [])].reverse()) {
    const error =
      link.name === 'TypeError'
        ? new TypeError(link.message)
        : Object.assign(new Error(link.message), { name: link.name });
    Object.assign(error, {
      ...(link.code === undefined ? {} : { code: link.code }),
      ...(link.syscall === undefined ? {} : { syscall: link.syscall }),
      ...(link.errno === undefined ? {} : { errno: link.errno }),
      ...(cause === undefined ? {} : { cause }),
    });
    cause = error;
  }
  return cause;
}

function signInStepError(result: SignInStepResult): Error {
  if (result.outcome !== 'request_failed') return new Error('Login failed.');
  const error = new Error(result.message);
  if (result.failureClass === 'network_error')
    return classifyFetchFailure(
      rebuildTransportFailure(result.transport),
      error,
    );
  return result.httpStatus !== null && result.httpStatus >= 500
    ? classifyError(error, 'external.service_unavailable')
    : error;
}

function signInExchangeError(result: SignInRequestFailure): Error {
  const failure = new CloudOAuthExchangeError(
    result.message,
    result.failureClass,
    result.httpStatus,
  );
  if (result.failureClass === 'network_error')
    return classifyFetchFailure(
      rebuildTransportFailure(result.transport),
      failure,
    );
  return result.httpStatus !== null && result.httpStatus >= 500
    ? classifyError(failure, 'external.service_unavailable')
    : failure;
}

function refusedOutcome(
  result: Extract<SignInStepResult, { outcome: 'refused' }>,
): CanopyCloudLoginOutcome {
  return {
    outcome: 'refused',
    error: result.error,
    ...(result.retryAfterSeconds === undefined
      ? {}
      : { retryAfterSeconds: result.retryAfterSeconds }),
  };
}

function revokeMintedKey(tokenResponse: CanopyJsonValue): void {
  const token = isRecord(tokenResponse) ? tokenResponse.token : undefined;
  if (typeof token !== 'string' || !token) return;
  void runCloudSignInStepInDaemon({ action: 'revoke-key', apiKey: token })
    .then((result) => {
      if (result.outcome !== 'revoked')
        process.stderr.write(
          '[canopy-cloud-oauth] could not revoke the key of an abandoned login\n',
        );
    })
    .catch(() => undefined);
}

function endAbandonedStep(result: SignInStepResult): void {
  if (result.outcome === 'two_factor_required')
    void runCloudSignInStepInDaemon({
      action: 'two-factor.cancel',
      challengeId: result.challengeId,
    }).catch(() => undefined);
  if (result.outcome === 'signed_in') revokeMintedKey(result.tokenResponse);
}

function signedInTokenResponse(
  result: SignInStepResult,
): DesktopOAuthTokenResponse {
  if (result.outcome === 'request_failed') throw signInExchangeError(result);
  if (result.outcome !== 'signed_in')
    throw new CloudOAuthExchangeError(
      'The login ended before its code was exchanged.',
      'invalid_response',
      null,
    );
  try {
    return parseDesktopOAuthTokenResponse(result.tokenResponse);
  } catch (error) {
    revokeMintedKey(result.tokenResponse);
    throw new CloudOAuthExchangeError(
      error instanceof Error ? error.message : 'Token response was invalid.',
      'invalid_response',
      null,
    );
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
  } catch {}
}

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

function writeSuccessPage(
  response: ServerResponse,
  accountName: string | null | undefined,
): void {
  const name = accountName?.trim() ?? '';
  const readyLine = `${BRAND.displayName} Desktop is ready to go.`;
  writeBrandedCallbackPage(response, 200, {
    tone: 'success',
    title: 'Desktop connected',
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

function writeAlreadyFinishedPage(response: ServerResponse): void {
  writeBrandedCallbackPage(response, 200, {
    tone: 'neutral',
    title: 'Login finished',
    message: `This login link has already been used. Check ${BRAND.displayName} Desktop for the result.`,
    hint: `You can close this tab.`,
    scrubQuery: true,
  });
}

function writeSignInInProgressPage(response: ServerResponse): void {
  writeBrandedCallbackPage(response, 200, {
    tone: 'neutral',
    title: 'Finishing login',
    message: `${BRAND.displayName} Desktop is completing this login.`,
    hint: `You can close this tab.`,
    scrubQuery: true,
  });
}

function writeTwoFactorPage(response: ServerResponse): void {
  writeBrandedCallbackPage(response, 200, {
    tone: 'neutral',
    title: 'Finish in the app',
    message: `Enter your two-factor code in ${BRAND.displayName} Desktop to finish logging in.`,
    hint: `You can close this tab.`,
    scrubQuery: true,
  });
}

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

function writeErrorPage(response: ServerResponse, detail: string): void {
  writeBrandedCallbackPage(response, 200, {
    tone: 'error',
    title: `Couldn't connect`,
    message: `Head back to ${BRAND.displayName} Desktop and try again.`,
    detail,
    scrubQuery: true,
  });
}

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

let startGeneration = 0;
let cancelledGeneration = 0;

let commitMutex: Promise<unknown> = Promise.resolve();

let enforcedSettingsMutex: Promise<void> = Promise.resolve();

const COMMIT_QUEUE_TIMEOUT_MS = 30_000;

class CommitQueueTimeoutError extends Error {
  constructor() {
    super('Timed out waiting for a previous login to finish saving.');
    this.name = 'CommitQueueTimeoutError';
  }
}

function runExclusiveCommit<T>(
  work: () => Promise<T>,
  options?: { abandonSignal?: AbortSignal },
): Promise<T> {
  const abandonSignal = options?.abandonSignal;
  let abandoned = false;
  let acquired = false;
  let releaseWaiters: (() => void) | undefined;

  const run = async (): Promise<T> => {
    acquired = true;
    releaseWaiters?.();
    if (abandoned) {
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
  cancelledGeneration = startGeneration;
  dropPendingTwoFactor();
  pendingLogin?.cancel('cancelled');
}

export function startCanopyCloudSignIn(options: {
  guestLinkTicket?: string | null;
  provider?: DesktopSignInProviderId;
}): Promise<CanopyCloudLoginOutcome> {
  const generation = ++startGeneration;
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
  getCanopyCloudBaseUrl();
  const state = randomBytes(32).toString('base64url');
  const correlationId = createHash('sha256')
    .update(state)
    .digest('hex')
    .slice(0, 16);
  const startedAtMs = Date.now();
  let currentStage: CloudOAuthDiagnosticStage = 'start';
  const clientDeviceId = await getDesktopOAuthClientDeviceId();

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

  const client = signInClient(clientDeviceId);
  const controller = new AbortController();

  let timeoutId: NodeJS.Timeout | undefined;
  let settled = false;
  let committing = false;
  let handling = false;
  let server: Server | null = null;
  let currentPending: PendingLogin | null = null;
  let redirectUri = '';
  let boundLoopbackPort: number | undefined;
  let terminalDiagnosticRecorded = false;
  let callbackRejectionDiagnosticRecorded = false;
  let committedLogin: CanopyCloudLoginOutcome | null = null;
  let attemptId: string | null = null;
  const takeAttempt = (): string => {
    const taken = attemptId;
    attemptId = null;
    if (!taken) throw new Error('OAuth login has no started attempt.');
    return taken;
  };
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
              const challenge = requestUrl.searchParams.get(
                'two_factor_challenge',
              );
              if (challenge && !error && !code) {
                const held = await runCloudSignInStepInDaemon({
                  action: 'browser.callback',
                  attemptId: takeAttempt(),
                  twoFactorChallenge: challenge,
                });
                if (held.outcome !== 'two_factor_required') {
                  throw signInStepError(held);
                }
                if (settled) {
                  endAbandonedStep(held);
                  writeErrorPage(response, 'This login was already cancelled.');
                  return;
                }
                pendingTwoFactor = {
                  challengeId: held.challengeId,
                  correlationId,
                  clientDeviceId,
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
            let exchanged: SignInStepResult | null = null;
            try {
              exchanged = await runCloudSignInStepInDaemon({
                action: 'browser.callback',
                attemptId: takeAttempt(),
                code,
              });
              tokenResponse = signedInTokenResponse(exchanged);
            } catch (exchangeError) {
              if (!settled) {
                recordTerminalDiagnostic('exchange_failed', address.port, {
                  failureClass:
                    exchangeError instanceof CloudOAuthExchangeError
                      ? exchangeError.failureClass
                      : exchangeError instanceof
                          DaemonCloudSignInUnavailableError
                        ? 'network_error'
                        : 'invalid_response',
                  httpStatus:
                    exchangeError instanceof CloudOAuthExchangeError
                      ? exchangeError.httpStatus
                      : null,
                });
              }
              throw exchangeError;
            }
            if (settled) {
              if (exchanged) endAbandonedStep(exchanged);
              writeErrorPage(response, 'This login was already cancelled.');
              return;
            }

            let completedLogin: CanopyCloudOAuthLoginResult;
            currentStage = 'persist';
            try {
              completedLogin = await runExclusiveCommit(
                async () => {
                  if (settled || generation <= cancelledGeneration) {
                    throw new LoginAbandonedError();
                  }
                  committing = true;
                  const persisted = await persistCompletedLogin(tokenResponse);
                  enforcedSettingsApplied = applyEnforcedSettingsDetached(
                    persisted.account,
                  );
                  return persisted;
                },
                { abandonSignal: controller.signal },
              );
            } catch (persistError) {
              committing = false;
              if (persistError instanceof LoginAbandonedError) {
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

            committedLogin = { outcome: 'signed_in', ...completedLogin };
            try {
              writeSuccessPage(response, tokenResponse.account.name);
              focusMainWindow({ steal: !isE2eBuild() });
            } catch {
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
              if (!response.writableEnded) {
                response.end();
              }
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
              } catch {}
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

        void runCloudSignInStepInDaemon({
          action: 'browser.begin',
          ...(provider ? { provider } : {}),
          state,
          correlationId,
          redirectUri,
          client,
          ...(guestLinkTicket ? { guestLinkTicket } : {}),
        }).then(
          (begun) => {
            if (begun.outcome === 'started') {
              if (settled) {
                void endSignInAttempt(begun.attemptId, true);
                return;
              }
              attemptId = begun.attemptId;
              if (provider) {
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
              }
              openBrowser(begun.url);
              return;
            }
            if (settled) return;
            if (begun.outcome === 'refused') {
              recordTerminalDiagnostic('refused', address.port, {
                refusal: begun.error,
              });
              finish(null, { outcome: 'refused', error: begun.error });
              return;
            }
            abandon(signInStepError(begun), 'flow_create_failed');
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
    const result = await loginPromise;
    finalOutcome = result.outcome;
    await enforcedSettingsApplied;
    return result;
  } finally {
    if (pendingLogin === currentPending) {
      pendingLogin = null;
    }
    if (server) {
      await closeServer(server);
    }
    if (attemptId) {
      void endSignInAttempt(
        attemptId,
        finalOutcome !== 'signed_in' &&
          finalOutcome !== 'two_factor_required' &&
          finalOutcome !== 'refused',
      );
    }
  }
}

function directFlowEndpoint(baseUrl: string, path: string): string {
  return `${baseUrl}/api/v1/desktop-auth/${path}`;
}

export type CanopyCloudDirectStepRequest =
  | { method: 'email-sign-in'; email: string; password: string }
  | { method: 'email-sign-up'; email: string; password: string }
  | { method: 'email-verify'; email: string; code: string }
  | { method: 'email-request-reset'; email: string }
  | { method: 'email-reset'; email: string; code: string; password: string };

function endSignInAttempt(
  attemptId: string,
  cancelFlow: boolean,
): Promise<void> {
  return runCloudSignInStepInDaemon({
    action: 'browser.end',
    attemptId,
    cancelFlow,
  }).then(
    () => undefined,
    () => undefined,
  );
}

async function commitDirectLogin(input: {
  generation: number;
  result: SignInStepResult;
  correlationId: string;
  clientDeviceId: string;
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
    tokenResponse = signedInTokenResponse(input.result);
  } catch (error) {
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

function abandonedError(generation: number): OAuthLoginEndedError {
  return new OAuthLoginEndedError(
    generation !== startGeneration ? 'replaced' : 'cancelled',
  );
}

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

async function runDirectStepInDaemon(
  params: CoreCloudAccountSignInStepParams,
  generation: number,
  signal: AbortSignal,
): Promise<SignInStepResult> {
  try {
    return await runCloudSignInStepInDaemon(params);
  } catch (error) {
    if (signal.aborted) throw abandonedError(generation);
    throw error;
  }
}

export async function runCanopyCloudDirectStep(
  request: CanopyCloudDirectStepRequest,
  options: { guestLinkTicket?: string | null } = {},
): Promise<CanopyCloudLoginOutcome> {
  if (request.method !== 'email-sign-in') {
    const result = await runCloudSignInStepInDaemon({
      action: 'email',
      request,
    });
    if (result.outcome === 'refused') return refusedOutcome(result);
    if (result.outcome === 'verification_required') {
      return { outcome: 'verification_required' };
    }
    if (result.outcome === 'ok') return { outcome: 'ok' };
    throw signInStepError(result);
  }

  const startedAtMs = Date.now();
  const { generation, controller, release } = beginDirectStep();
  dropPendingTwoFactor();
  const state = randomBytes(32).toString('base64url');
  const correlationId = createHash('sha256')
    .update(state)
    .digest('hex')
    .slice(0, 16);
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
    const result = await runDirectStepInDaemon(
      {
        action: 'email',
        state,
        correlationId,
        request,
        client: signInClient(clientDeviceId),
        ...(options.guestLinkTicket
          ? { guestLinkTicket: options.guestLinkTicket }
          : {}),
      },
      generation,
      controller.signal,
    );
    if (controller.signal.aborted) {
      endAbandonedStep(result);
      throw abandonedError(generation);
    }
    if (result.outcome === 'refused') {
      recordOAuthDiagnostic({
        kind: 'cloud_oauth_login_failed',
        stage: 'direct_step',
        outcome: 'refused',
        refusal: result.error,
        startedAtMs,
        correlationId,
        clientDeviceId,
        method: 'email',
      });
      return refusedOutcome(result);
    }
    if (result.outcome === 'verification_required') {
      return { outcome: 'verification_required' };
    }
    if (result.outcome === 'two_factor_required') {
      if (generation !== startGeneration || generation <= cancelledGeneration) {
        endAbandonedStep(result);
        throw abandonedError(generation);
      }
      pendingTwoFactor = {
        challengeId: result.challengeId,
        correlationId,
        clientDeviceId,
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
    if (result.outcome === 'request_failed' && result.stage === 'request') {
      throw signInStepError(result);
    }
    if (result.outcome !== 'signed_in' && result.outcome !== 'request_failed') {
      return { outcome: 'refused', error: 'failed' };
    }
    return await commitDirectLogin({
      generation,
      result,
      correlationId,
      clientDeviceId,
      method: 'email',
      startedAtMs,
      signal: controller.signal,
    });
  } finally {
    release();
  }
}

export async function completeCanopyCloudTwoFactor(
  code: string,
): Promise<CanopyCloudLoginOutcome> {
  if (!hasPendingCanopyCloudTwoFactor() || !pendingTwoFactor) {
    return { outcome: 'refused', error: 'flow_expired' };
  }
  const pending = pendingTwoFactor;
  const { generation, controller, release } = beginDirectStep();
  try {
    const result = await runDirectStepInDaemon(
      { action: 'two-factor', challengeId: pending.challengeId, code },
      generation,
      controller.signal,
    );
    const challengeSpent =
      result.outcome === 'refused'
        ? result.error !== 'invalid_code' && result.error !== 'rate_limited'
        : result.outcome === 'signed_in' ||
          (result.outcome === 'request_failed' && result.stage === 'exchange');
    if (challengeSpent && pendingTwoFactor === pending) {
      pendingTwoFactor = null;
    }
    if (controller.signal.aborted) {
      endAbandonedStep(result);
      throw abandonedError(generation);
    }
    if (result.outcome === 'refused') {
      recordOAuthDiagnostic({
        kind: 'cloud_oauth_login_failed',
        stage: 'two_factor_required',
        outcome: 'refused',
        refusal: result.error,
        startedAtMs: pending.startedAtMs,
        correlationId: pending.correlationId,
        clientDeviceId: pending.clientDeviceId,
        method: pending.method,
      });
      return refusedOutcome(result);
    }
    if (result.outcome === 'request_failed' && result.stage === 'request') {
      throw signInStepError(result);
    }
    if (result.outcome !== 'signed_in' && result.outcome !== 'request_failed') {
      return { outcome: 'refused', error: 'failed' };
    }
    return await commitDirectLogin({
      generation,
      result,
      correlationId: pending.correlationId,
      clientDeviceId: pending.clientDeviceId,
      method: pending.method,
      startedAtMs: pending.startedAtMs,
      signal: controller.signal,
    });
  } finally {
    release();
  }
}

export type CanopyCloudSignInMethods =
  | { kind: 'direct'; options: DesktopSignInOptions }
  | { kind: 'legacy' };

export async function fetchCanopyCloudSignInMethods(): Promise<CanopyCloudSignInMethods> {
  const baseUrl = getCanopyCloudBaseUrl();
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

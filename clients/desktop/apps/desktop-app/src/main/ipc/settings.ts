import { logMainProcessError } from '../lib/main-process-logging';
import { setModelGatewayEgressOrigins } from '../local-only/gateway-egress-origin';
import { guestSessionsAvailable } from '../local-only/hosted-features';
import { saveGitHubPat } from '../lib/github-pat-save';
import {
  captureGitHubCredentialStateReset,
  unwrapGitHubCredentialStateResetOutcome,
} from '../lib/github-credential-state-reset-outcome';
import { createAppError } from '@canopy/protocol/app-errors';
import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import {
  classifyFetchFailure,
  classifySystemError,
} from '@canopy/desktop-shared/node/lib/app-error-classification';
import { reportSecureStorageFailure } from '../observability/secure-storage-failure-reporter';
import {
  observeProviderConnection,
  withProviderConnectionAttempt,
} from '../lib/provider-connection-events';
import { BrowserWindow } from 'electron';
import { loadCloudReleaseNotes } from '../canopy-cloud/release-notes';
import {
  getCanopyCloudBaseUrlInDaemon,
  getCanopyCloudSignInMethodsInDaemon,
} from '../canopy-cloud/daemon-cloud-endpoint-route';
import {
  requestGuestLinkTicketInDaemon,
  revokeReplacedDesktopKeyInDaemon,
} from '../canopy-cloud/daemon-cloud-sign-in-keys';
import { OAuthLoginEndedError } from '../canopy-cloud/oauth-login-errors';
import { isIssueTrackerOffered } from '../canopy-runtime/issue-tracker-rollout';
import { parseLinearIssueSearchQuery } from '@canopy/protocol/reference-previews';
import { BRAND } from '@canopy/brand/current';
import { parseCanopyCloudSignInRequest } from '../canopy-cloud/sign-in-request';
import {
  IPC_CHANNELS,
  type AgentProviderAuthStatus,
  type CanopyCloudAccountPublicState,
  type CanopyCloudAiCreditsState,
  type CanopyCloudSignInMethods,
  type CanopyCloudSignInRequest,
  type CanopyCloudSignInResult,
  type SecureStorageRecheckResult,
  type CanopyCloudEntitlementsState,
  type CloudDigestPreferences,
  type CloudDigestPreferencesState,
  type MobileActivationState,
  type MobileActivationLoadOptions,
  type CanopyServerStatus,
  type NativeAiCreditsAvailability,
  type AiCreditsScopeRequest,
  type GitHubCliStatus,
  type StarSourceRepositoryResult,
  type GitHubPermissionsRequest,
  type GitHubPermissionsStatus,
  type LinearCredentialPresence,
  type LinearStatus,
  type LinearTicketSearchResult,
  type ModelGatewayCredentialInput,
  type ModelGatewayCredentialState,
  type ModelGatewayCredentialValidation,
  type ModelGatewayKeyStatus,
  type ResetUnreadableCanopyCloudAccountResult,
  type SecureStorageFailure,
  type CredentialReadFailure,
  type CredentialSaveResult,
  type StoredSecretReadResult,
} from '@canopy/desktop-shared/types';
import {
  normalizeModelGatewayBaseUrl,
  type CanopyAccountResponse,
} from '@canopy/protocol/canopy-server';
import { accountSignInStepSignsIn } from '@canopy/protocol/canopy-server/desktop-sign-in';
import { MEMORY_SEARCH_CAPABILITY } from '@canopy/protocol/memory';
import type {
  AiCreditsBalance,
  AiCreditsSubscription,
  OrgAiCreditsSpendable,
  WorkOwner,
} from '@canopy/protocol/llm-gateway';
import { AI_CREDITS_WORK_OWNER_HEADER } from '@canopy/protocol/llm-gateway';
import { serializeWorkspaceContext } from '@canopy/protocol/workspace-context';
import { scopeAiCreditsBalanceToWorkOwner } from '@canopy/desktop-shared/lib/ai-credits-funding';
import { resolveAiCreditsScopeOwner } from '../agents/work-owner';
import type { ProviderCarryoverSummary } from '@canopy/desktop-shared/types/provider-carryover';
import { validateId } from '../lib/validation';
import { modelGatewayAccountFields } from '@canopy/desktop-shared/lib/org-enforced-parsing';
import {
  CANOPY_ACCOUNT_REFRESH_REPLACED_FIELDS,
  canopyAccountRefreshFields,
  parseCanopyAccountSnapshot,
} from '@canopy/protocol/canopy-server/account-snapshot';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import type { CanopyGuestConsent } from '@canopy/desktop-shared/constants/consent';
import {
  invalidateTokenCache,
  resolveGitHubToken,
  readStoredPatWithStatus,
} from '../lib/github-auth';
import {
  initializeGitHubPatEnvRuntime,
  invalidateGitHubPatEnvCache,
} from '../lib/github-pat-env';
import { getGitHubBroker } from '../lib/github-broker';
import { probeGitHubPermissions } from '../lib/github-permissions';
import { resetGitHubPullRequestReadModel } from '../lib/github-pr-read-model';
import { resetGitHubMergeQueueReadModel } from '../lib/github-merge-queue-read-model';
import {
  getCanopyCloudBaseUrl,
  isCloudOffInLocalOnlyBuild,
} from '../canopy-cloud/config';
import {
  beginCanopyCloudSessionProbe,
  isCurrentCanopyCloudSessionProbe,
  type CanopyCloudSessionProbe,
} from '../canopy-cloud/session-status';
import { openAuthenticatedCloudPage } from '../canopy-cloud/authenticated-cloud-page';
import { openAuthenticatedCloudPageRequest } from '../services/authenticated-cloud-page-open';
import type { AuthenticatedCloudPageResult } from '@canopy/desktop-shared/lib/authenticated-cloud-page-request';
import {
  getUnstoppableDomainsAiCreditsManageUrl,
  getUnstoppableDomainsAiCreditsPurchaseUrl,
} from '../unstoppable-domains/config';
import {
  CanopyCloudClientError,
  requestCanopyCloudJson,
  revokeCurrentOAuthDesktopKey,
  revokeDeviceRelayAccess,
  trackSignOutRevocation,
} from '../canopy-cloud/client';
import {
  probeEntitlementsWithModelLibrary,
  subscribeModelLibraryAccess,
} from '../canopy-cloud/model-library-access';
import { sendToWebContents } from '../lib/web-contents-send';
import {
  loadCloudDigestPreferences,
  saveCloudDigestPreferences,
} from '../canopy-cloud/digest-preferences';
import {
  loadInstallUpdateEmailPreference,
  saveInstallUpdateEmailPreference,
} from '../canopy-cloud/install-update-email-preference';
import {
  loadArtifactShareEmailPreference,
  saveArtifactShareEmailPreference,
} from '../canopy-cloud/artifact-share-email-preference';
import {
  invalidateMobileActivationCache,
  probeMobileActivation,
} from '../canopy-cloud/mobile-activation';
import {
  CANOPY_CLOUD_STORAGE_UNAVAILABLE_ERROR,
  assertCanopyCloudStorageAvailable,
  applyCanopyCloudSessionProbeResult,
  readCanopyCloudAccountWithStatus,
  type CanopyCloudAccountEntry,
  clearCanopyCloudAccountUnlessGuest,
  hasCanopyCloudIdentityChanged,
  loadCanopyCloudAccount,
  loadCanopyCloudAccountPublicState,
  resetUnreadableCanopyCloudAccount,
  saveCanopyCloudAccountIfUnchanged,
  saveManualCanopyCloudAccount,
  toPublicCanopyCloudAccountState,
} from '../lib/canopy-cloud-account-store';
import { applyEnforcedSettings } from '../services/org-enforced-settings';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { sendToAllWindows } from '../lib/window-send';
import { rebindLedgerGuestScopes } from '../ledger/sync-host';
import {
  readPreferencesFile,
  writePreferencesFile,
} from '../lib/preferences-store';
import { registerIpcHandler } from './register';
import type { DesktopIpcCallerResolver } from './file-tree';
import type { CoreIntegrationDispatcher } from '../canopy-runtime/core-integration-adapter';
import {
  getGitHubCliStatus,
  starSourceRepository,
} from '../canopy-runtime/github-integration-dispatch';
import {
  validateLinearTokenForIpc,
  validateStoredLinearTokenForIpc,
} from '../canopy-runtime/linear-integration-dispatch';
import {
  searchIssueTrackerIssuesInDaemon,
  searchLinearIssuesThroughIssueTrackers,
  type IssueTrackerSearchRoute,
} from '../canopy-runtime/daemon-issue-tracker-search-route';
import { buildBranchPrefix } from '../lib/branch-prefix';
import type { IssueTrackerSearchResponse } from '@canopy/protocol/issue-trackers';
import {
  readLinearCredentialPresenceOnDaemon,
  saveLinearTokenOnDaemon,
} from '../canopy-runtime/daemon-linear-token-route';
import {
  desktopCredentialValidateRoute,
  validateCanopyCloudApiKeyThroughCore,
  validateModelGatewayCredentialForIpc,
  type CredentialValidateRoute,
} from '../canopy-runtime/credential-validate-dispatch';
import type { CredentialProbeOutcome } from '@canopy/core-runtime/node/github/core-integration';
import {
  issueTrackerCredentialWriteOf,
  REQUIRED_CANOPY_CLOUD_CAPABILITIES,
} from '@canopy/protocol/canopy-core';
import { getFeatureFlagService } from '../feature-flags';
import { noteRefreshedAccount } from '../feature-flags/account-targeting';
import {
  DEFAULT_DIGEST_PREFERENCES,
  parseDigestPreferences,
} from '@canopy/protocol/digests';
import {
  parseArtifactShareEmailPreference,
  parseInstallUpdateEmailPreference,
  type ArtifactShareEmailPreference,
  type ArtifactShareEmailPreferenceState,
  type InstallUpdateEmailPreference,
} from '@canopy/protocol/account-notifications';
import {
  readCodexSettingsAuthStatus,
  readClaudeSettingsAuthStatus,
} from '../auth/provider-auth-state';
import { invalidateReconcileViewerCache } from '../lib/github-pr-reconcile';
import {
  getSecretStoragePolicy,
  getSecureStorageFailure,
  recheckSecretStorage,
} from '../lib/secure-storage-policy';
import {
  defaultModelGatewayId,
  GatewayCredentialAccountChangedError,
  GatewayCredentialAuthorizationUnavailableError,
  GatewayCredentialStorageUnavailableError,
  isModelGatewayCredentialStorageAvailable,
} from '../lib/model-gateway-credential-store';
import { ModelGatewayCredentialSaveParamsSchema } from '@canopy/protocol/canopy-core/core';
import {
  legacyModelGatewayCredentialSave,
  runModelGatewayCredentialSave,
  type ModelGatewayCredentialSaveRun,
  type ModelGatewayCredentialSaveSettlement,
} from '../lib/model-gateway-credential-save-outcome';
import {
  getCurrentModelGatewayIndex,
  refreshPersonalGatewayKey,
} from '../lib/model-gateway-state';
import { isModelGatewayUsedOnThisComputer } from '../lib/model-gateway-device-use';
import { LOCAL_MODEL_GATEWAY_ACCOUNT_ID } from '../lib/local-model-gateway-store';
import {
  authorizeModelGatewayCustodySave,
  legacyModelGatewayCustodyError,
  modelGatewayConnectionFingerprint,
  modelGatewayCustodyAccount,
  readModelGatewayCustodyStatus,
  subscribeModelGatewayCustodyKeyChanges,
  withLegacyGatewayErrors,
} from '../canopy-runtime/model-gateway-custody-callers';
import {
  clearModelGatewayCredentialInDaemon,
  saveModelGatewayCredentialInDaemon,
} from '../canopy-runtime/electron-daemon-model-gateway-custody-access';
import { normalizeUuid } from '@canopy/protocol/workspace-owner';
import { broadcastModelRegistryUpdated } from '../models/model-registry';
import { invalidateModelGatewaySessions } from '@canopy/core-runtime/node/agent/session';

const CANOPY_CLOUD_REQUEST_TIMEOUT_MS = 15_000;
const CLOUD_DISPLAY_NAME = `${BRAND.displayName} Cloud`;
const GUEST_MANUAL_KEY_REPLACEMENT_ERROR =
  'A manual API key cannot replace a guest session. Log in with your browser to keep your guest work.';
const SUPERSEDED_MANUAL_KEY_SAVE_ERROR =
  'The connected account changed while the API key was being validated. Review the current account and try again.';

type DesktopCanopyServerStatus = CanopyServerStatus & {
  credentialRejected?: boolean;
  memorySearchOrganizationExternalId?: string;
  memorySearchOrganizationExternalIds?: string[];
  organizationsRefreshed?: boolean;
  personalOrganizationId?: string | null;
  personalModelGateway?: CanopyAccountResponse['personalModelGateway'];
  personalModelGateways?: CanopyAccountResponse['personalModelGateways'];
  personalModelGatewayEnforcementUnavailable?: boolean;
  personalModelGatewayConfig?: CanopyAccountResponse['personalModelGatewayConfig'];
  organizationModelGatewayConfigs?: CanopyAccountResponse['organizationModelGatewayConfigs'];
};

function refreshFeatureFlagContextAfterSettingsChange(reason: string): void {
  void getFeatureFlagService()
    .refreshContext()
    .catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(
        `[settings] Failed to refresh feature flag context after ${reason}: ${message}\n`,
      );
    });
}

function resetGitHubCredentialState(): void {
  invalidateTokenCache();
  invalidateGitHubPatEnvCache();
  getGitHubBroker().resetCredentials();
  resetGitHubPullRequestReadModel();
  resetGitHubMergeQueueReadModel();
  invalidateReconcileViewerCache();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function buildWellKnownUrl(baseUrl: string): string {
  return `${baseUrl}/.well-known/${BRAND.web.wellKnownNamespace}`;
}

function buildAccountUrl(baseUrl: string): string {
  return `${baseUrl}/api/v1/${BRAND.web.apiNamespace}/account`;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

async function fetchCanopyCloud(
  url: string,
  init: RequestInit,
): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort();
  }, CANOPY_CLOUD_REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      ...init,
      signal: controller.signal,
    });
    const body = await response.blob();
    return new Response(body.size === 0 ? null : body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } finally {
    clearTimeout(timeoutId);
  }
}

async function readJsonResponse<T>(response: Response): Promise<T> {
  const payload: unknown = await response.json();
  return payload as T;
}

async function readErrorResponse(response: Response): Promise<string> {
  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    try {
      const payload: unknown = await response.json();
      if (
        payload &&
        typeof payload === 'object' &&
        'error' in payload &&
        typeof payload.error === 'string'
      ) {
        return payload.error;
      }
    } catch {}
  }

  const text = await response.text().catch(() => '');
  if (text.trim().length > 0) {
    return text.trim();
  }

  return `${response.status} ${response.statusText}`.trim();
}

function reportCanopyCloudProbeRefusal(
  stage: 'well-known' | 'account',
  status: number,
): void {
  if (status === 401 || status === 403) return;
  reportMainAppError(
    createAppError(
      status === 429 ? 'external.rate_limited' : 'external.service_unavailable',
      { source: `canopy-cloud.probe.${stage}.${status}` },
    ),
  );
}

function reportCanopyCloudProbeThrown(
  stage: 'well-known' | 'account',
  error: unknown,
): void {
  const source = `canopy-cloud.probe.${stage}`;
  reportMainAppError(
    isAbortError(error)
      ? createAppError('external.service_unavailable', {
          source: `${source}.timeout`,
        })
      : classifyFetchFailure(error, error),
    { source },
  );
}

async function probeCanopyCloud(
  apiKey: string,
): Promise<DesktopCanopyServerStatus> {
  let baseUrl: string;
  try {
    baseUrl = getCanopyCloudBaseUrl();
  } catch (error) {
    return {
      authenticated: false,
      capabilities: [],
      missingCapabilities: [...REQUIRED_CANOPY_CLOUD_CAPABILITIES],
      account: null,
      organizations: [],
      teams: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }

  let capabilities: string[] = [];
  try {
    const wellKnownResponse = await fetchCanopyCloud(
      buildWellKnownUrl(baseUrl),
      {
        headers: {
          Accept: 'application/json',
        },
      },
    );
    if (!wellKnownResponse.ok) {
      reportCanopyCloudProbeRefusal('well-known', wellKnownResponse.status);
      return {
        authenticated: false,
        capabilities: [],
        missingCapabilities: [...REQUIRED_CANOPY_CLOUD_CAPABILITIES],
        account: null,
        organizations: [],
        teams: [],
        error: await readErrorResponse(wellKnownResponse),
      };
    }

    const payload = await readJsonResponse<{ capabilities?: unknown }>(
      wellKnownResponse,
    );
    capabilities = Array.isArray(payload.capabilities)
      ? payload.capabilities.filter(
          (capability): capability is string => typeof capability === 'string',
        )
      : [];
  } catch (error) {
    reportCanopyCloudProbeThrown('well-known', error);
    return {
      authenticated: false,
      capabilities: [],
      missingCapabilities: [...REQUIRED_CANOPY_CLOUD_CAPABILITIES],
      account: null,
      organizations: [],
      teams: [],
      error: isAbortError(error)
        ? `${CLOUD_DISPLAY_NAME} request timed out.`
        : error instanceof Error
          ? error.message
          : `Failed to reach ${CLOUD_DISPLAY_NAME}.`,
    };
  }

  const missingCapabilities = REQUIRED_CANOPY_CLOUD_CAPABILITIES.filter(
    (capability) => !capabilities.includes(capability),
  );

  try {
    const accountResponse = await fetchCanopyCloud(buildAccountUrl(baseUrl), {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
    });

    if (!accountResponse.ok) {
      reportCanopyCloudProbeRefusal('account', accountResponse.status);
      return {
        ...(accountResponse.status === 401 ? { credentialRejected: true } : {}),
        authenticated: false,
        capabilities,
        missingCapabilities,
        account: null,
        organizations: [],
        teams: [],
        error: await readErrorResponse(accountResponse),
      };
    }

    const payload =
      await readJsonResponse<Partial<CanopyAccountResponse>>(accountResponse);
    const snapshot = parseCanopyAccountSnapshot(payload, capabilities);
    const effectiveMissingCapabilities =
      REQUIRED_CANOPY_CLOUD_CAPABILITIES.filter(
        (capability) => !snapshot.capabilities.includes(capability),
      );
    return {
      ...snapshot,
      authenticated: true,
      missingCapabilities: effectiveMissingCapabilities,
      account: payload.account ?? null,
      error:
        effectiveMissingCapabilities.length > 0
          ? `${CLOUD_DISPLAY_NAME} is missing required capabilities: ${effectiveMissingCapabilities.join(', ')}`
          : null,
    };
  } catch (error) {
    reportCanopyCloudProbeThrown('account', error);
    return {
      authenticated: false,
      capabilities,
      missingCapabilities,
      account: null,
      organizations: [],
      teams: [],
      error: isAbortError(error)
        ? `${CLOUD_DISPLAY_NAME} request timed out.`
        : error instanceof Error
          ? error.message
          : `Failed to reach ${CLOUD_DISPLAY_NAME}.`,
    };
  }
}

export type CanopyCloudKeyForDaemonProbe =
  | {
      readonly kind: 'key';
      readonly apiKey: string;
      readonly expected: string;
    }
  | {
      readonly kind: 'answer';
      readonly legacy: CanopyServerStatus;
      readonly outcome: CredentialProbeOutcome;
    };

export async function resolveCanopyCloudKeyForDaemonProbe(
  secret: string | undefined,
): Promise<CanopyCloudKeyForDaemonProbe> {
  const storedRead = secret ? null : await readCanopyCloudAccountWithStatus();
  if (storedRead && storedRead.status !== 'ok') {
    if (storedRead.status === 'error' && !storedRead.secureStorageFailure)
      throw storedRead.error;
    return {
      kind: 'answer',
      legacy: failedCanopyCloudStatus(
        CANOPY_CLOUD_STORAGE_UNAVAILABLE_ERROR,
        storedRead.secureStorageFailure,
      ),
      outcome: { kind: 'storage-unavailable', cause: storedRead.error },
    };
  }
  const storedApiKey =
    storedRead?.status === 'ok' ? (storedRead.entry?.apiKey ?? '') : '';
  const apiKey = secret || storedApiKey;
  if (!apiKey) {
    return {
      kind: 'answer',
      legacy: failedCanopyCloudStatus(
        `${CLOUD_DISPLAY_NAME} API key is required.`,
      ),
      outcome: {
        kind: 'verdict',
        verdict: { valid: false, errorKind: 'invalid' },
      },
    };
  }
  let expected: string;
  try {
    expected = getCanopyCloudBaseUrl();
  } catch (error) {
    return {
      kind: 'answer',
      legacy: failedCanopyCloudStatus(
        error instanceof Error ? error.message : String(error),
      ),
      outcome: { kind: 'not-configured', cause: error },
    };
  }
  return { kind: 'key', apiKey, expected };
}

export function canopyCloudKeyCheckUnavailableStatus(): CanopyServerStatus {
  return failedCanopyCloudStatus(
    `The background service is unavailable, so the ${CLOUD_DISPLAY_NAME} API key could not be checked. Try again.`,
  );
}

async function validateCanopyCloudApiKey(
  request: { apiKey?: string },
  route: CredentialValidateRoute,
): Promise<CanopyServerStatus> {
  const requestApiKey = String(request.apiKey ?? '').trim();
  return validateCanopyCloudApiKeyThroughCore(
    route,
    requestApiKey || undefined,
    () =>
      Promise.resolve(
        failedCanopyCloudStatus(`${CLOUD_DISPLAY_NAME} API key is too long.`),
      ),
  );
}

export interface CanopyCloudAccountRefreshResult {
  outcome:
    | 'applied'
    | 'superseded'
    | 'offline'
    | 'unauthenticated'
    | 'stale-probe'
    | 'no-key';
  billingStatesRefreshed: boolean;
}

interface PendingAccountRefresh {
  promise: Promise<CanopyCloudAccountRefreshResult>;
  waiting: boolean;
}

const accountRefreshes = new Map<string, PendingAccountRefresh>();

function accountRefreshResult(
  outcome: CanopyCloudAccountRefreshResult['outcome'],
  billingStatesRefreshed = false,
): CanopyCloudAccountRefreshResult {
  return { outcome, billingStatesRefreshed };
}

export async function reprobeAndApplyCanopyCloudEnforcedSettings(): Promise<boolean> {
  const result = await refreshCanopyCloudAccountWithOutcome();
  return result.billingStatesRefreshed;
}

export async function refreshCanopyCloudAccountWithOutcome(): Promise<CanopyCloudAccountRefreshResult> {
  const sessionProbe = beginCanopyCloudSessionProbe();
  const expected = await loadCanopyCloudAccount();
  if (!expected || expected.apiKey.trim().length === 0)
    return accountRefreshResult('no-key');
  const previous = accountRefreshes.get(expected.apiKey);
  if (previous?.waiting) return previous.promise;
  const pending: PendingAccountRefresh = {
    promise: Promise.resolve(accountRefreshResult('stale-probe')),
    waiting: previous !== undefined,
  };
  const run = (): Promise<CanopyCloudAccountRefreshResult> => {
    pending.waiting = false;
    return reprobeAndApplyAccountSnapshot(expected, sessionProbe);
  };
  pending.promise = (
    previous ? previous.promise.catch(() => undefined).then(run) : run()
  )
    .then((result) => {
      if (result.outcome === 'applied') accountRefreshAppliedGeneration += 1;
      return result;
    })
    .finally(() => {
      if (accountRefreshes.get(expected.apiKey) === pending)
        accountRefreshes.delete(expected.apiKey);
    });
  accountRefreshes.set(expected.apiKey, pending);
  return pending.promise;
}

const SETTINGS_WRITE_REFRESH_RETRY_DELAYS_MS = [1_000, 5_000, 15_000];

let accountRefreshAppliedGeneration = 0;
let settingsWriteRefreshRetriesStopped = false;
const settingsWriteRefreshRetryTimers = new Set<
  ReturnType<typeof setTimeout>
>();

function isRetryableAccountRefreshOutcome(
  outcome: CanopyCloudAccountRefreshResult['outcome'],
): boolean {
  return outcome === 'superseded' || outcome === 'offline';
}

export async function refreshAccountAfterSettingsWrite(
  operationName: string,
): Promise<void> {
  const result = await refreshCanopyCloudAccountWithOutcome();
  const generation = accountRefreshAppliedGeneration;
  if (result.outcome === 'applied') return;
  logMainProcessWarn('[settings] Post-write account refresh', {
    operation: operationName,
    attempt: 1,
    outcome: result.outcome,
  });
  if (!isRetryableAccountRefreshOutcome(result.outcome)) return;
  scheduleSettingsWriteRefreshRetry(operationName, generation, 0);
}

function scheduleSettingsWriteRefreshRetry(
  operationName: string,
  generation: number,
  retryIndex: number,
): void {
  const delay = SETTINGS_WRITE_REFRESH_RETRY_DELAYS_MS[retryIndex];
  if (delay === undefined || settingsWriteRefreshRetriesStopped) return;
  const timer = setTimeout(() => {
    settingsWriteRefreshRetryTimers.delete(timer);
    if (
      settingsWriteRefreshRetriesStopped ||
      accountRefreshAppliedGeneration !== generation
    )
      return;
    void refreshCanopyCloudAccountWithOutcome()
      .then((result) => {
        if (result.outcome === 'applied') return;
        logMainProcessWarn('[settings] Post-write account refresh', {
          operation: operationName,
          attempt: retryIndex + 2,
          outcome: result.outcome,
        });
        if (isRetryableAccountRefreshOutcome(result.outcome))
          scheduleSettingsWriteRefreshRetry(
            operationName,
            generation,
            retryIndex + 1,
          );
      })
      .catch((error: unknown) => {
        logMainProcessWarn('[settings] Post-write account refresh failed', {
          operation: operationName,
          attempt: retryIndex + 2,
          errorName:
            error instanceof Error ? error.constructor.name : typeof error,
        });
      });
  }, delay);
  timer.unref();
  settingsWriteRefreshRetryTimers.add(timer);
}

export function stopSettingsWriteRefreshRetries(): void {
  settingsWriteRefreshRetriesStopped = true;
  for (const timer of settingsWriteRefreshRetryTimers) clearTimeout(timer);
  settingsWriteRefreshRetryTimers.clear();
}

async function applyCachedAccountEnforcementIfCurrent(
  expected: CanopyCloudAccountEntry,
): Promise<void> {
  const current = await loadCanopyCloudAccount();
  if (
    !current ||
    current.apiKey !== expected.apiKey ||
    hasCanopyCloudIdentityChanged(expected, current)
  )
    return;
  await applyEnforcedSettings(toPublicCanopyCloudAccountState(current));
}

async function reprobeAndApplyAccountSnapshot(
  expected: CanopyCloudAccountEntry,
  sessionProbe: CanopyCloudSessionProbe,
): Promise<CanopyCloudAccountRefreshResult> {
  const entry = await loadCanopyCloudAccount();
  if (
    !isCurrentCanopyCloudSessionProbe(sessionProbe) ||
    !entry ||
    entry.apiKey !== expected.apiKey ||
    hasCanopyCloudIdentityChanged(expected, entry)
  )
    return accountRefreshResult('stale-probe');

  let status: DesktopCanopyServerStatus;
  try {
    status = await probeCanopyCloud(entry.apiKey);
  } catch {
    await applyCachedAccountEnforcementIfCurrent(entry);
    return accountRefreshResult('offline');
  }

  if (status.credentialRejected || (status.authenticated && status.account)) {
    await applyCanopyCloudSessionProbeResult(
      entry,
      sessionProbe,
      status.credentialRejected ? 'rejected' : 'accepted',
    );
  }

  if (!status.authenticated || !status.account) {
    await applyCachedAccountEnforcementIfCurrent(entry);
    return accountRefreshResult(
      status.credentialRejected ? 'unauthenticated' : 'offline',
    );
  }

  const entryWithoutReplacedFields: CanopyCloudAccountEntry = { ...entry };
  for (const field of CANOPY_ACCOUNT_REFRESH_REPLACED_FIELDS)
    delete entryWithoutReplacedFields[field];
  const nextAccount: CanopyCloudAccountEntry = {
    ...entryWithoutReplacedFields,
    ...canopyAccountRefreshFields(status),
    account: status.account,
    updatedAt: new Date().toISOString(),
  };
  if (status.organizationsRefreshed === true) noteRefreshedAccount(nextAccount);
  const saveResult = await saveCanopyCloudAccountIfUnchanged(
    nextAccount,
    entry,
    sessionProbe,
    status.organizationsRefreshed === true,
  );
  if (saveResult.status === 'superseded') {
    return accountRefreshResult('superseded');
  }
  const saved = saveResult.entry;
  if (
    status.organizationsRefreshed &&
    saved.organizationAccessLossState?.pending.length
  ) {
    void import('../services/organization-access-loss-service')
      .then(({ getOrganizationAccessLossService }) =>
        getOrganizationAccessLossService().process(
          saved.organizationAccessLossState?.pending ?? [],
        ),
      )
      .catch((error: unknown): void =>
        logMainProcessError(
          'Failed to process organization access loss:',
          error,
        ),
      );
  }
  await applyEnforcedSettings(toPublicCanopyCloudAccountState(saved));
  return accountRefreshResult('applied', status.orgBillingStates !== undefined);
}

export async function refreshCanopyCloudEnforcedSettings(): Promise<CanopyCloudAccountPublicState> {
  const refresh = await refreshCanopyCloudAccountWithOutcome();
  const account = await loadCanopyCloudAccountPublicState();
  return refresh.outcome === 'applied'
    ? { ...account, accountProbeApplied: true }
    : account;
}

function disconnectedAiCreditsState(): CanopyCloudAiCreditsState {
  return {
    connected: false,
    email: null,
    subscription: null,
    balance: null,
    noUdAccount: false,
    error: null,
    purchaseUrl: getUnstoppableDomainsAiCreditsPurchaseUrl(),
    manageUrl: getUnstoppableDomainsAiCreditsManageUrl(),
  };
}

export async function loadCanopyCloudAiCreditsBalance(
  owner: WorkOwner,
): Promise<AiCreditsBalance | null> {
  const account = toPublicCanopyCloudAccountState(
    await loadCanopyCloudAccount(),
  );
  if (!account.hasApiKey) return null;
  try {
    const balance = await requestCanopyCloudJson<AiCreditsBalance>(
      '/api/v1/ai-credits/balance',
      {
        headers: {
          [AI_CREDITS_WORK_OWNER_HEADER]: serializeWorkspaceContext(owner),
        },
      },
    );
    return scopeAiCreditsBalanceToWorkOwner(balance, owner);
  } catch {
    return null;
  }
}

export async function loadCanopyCloudAiCredits(
  owner?: WorkOwner,
): Promise<CanopyCloudAiCreditsState> {
  const account = toPublicCanopyCloudAccountState(
    await loadCanopyCloudAccount(),
  );
  if (!account.hasApiKey) {
    return disconnectedAiCreditsState();
  }

  const email = account.account?.email ?? null;
  const purchaseUrl = getUnstoppableDomainsAiCreditsPurchaseUrl();
  const manageUrl = getUnstoppableDomainsAiCreditsManageUrl();

  const [subscriptionResult, balanceResult] = await Promise.allSettled([
    requestCanopyCloudJson<AiCreditsSubscription>(
      '/api/v1/ai-credits/subscription',
    ),
    requestCanopyCloudJson<AiCreditsBalance>('/api/v1/ai-credits/balance', {
      ...(owner
        ? {
            headers: {
              [AI_CREDITS_WORK_OWNER_HEADER]: serializeWorkspaceContext(owner),
            },
          }
        : {}),
    }),
  ] as const);
  if (
    subscriptionResult.status === 'rejected' ||
    balanceResult.status === 'rejected'
  ) {
    const rejectedReason: unknown =
      subscriptionResult.status === 'rejected'
        ? subscriptionResult.reason
        : balanceResult.status === 'rejected'
          ? balanceResult.reason
          : undefined;
    const hasUnknownUdAccount =
      (subscriptionResult.status === 'rejected' &&
        subscriptionResult.reason instanceof CanopyCloudClientError &&
        subscriptionResult.reason.status === 404) ||
      (balanceResult.status === 'rejected' &&
        balanceResult.reason instanceof CanopyCloudClientError &&
        balanceResult.reason.status === 404);
    if (hasUnknownUdAccount) {
      return {
        connected: true,
        email,
        subscription: null,
        balance: null,
        noUdAccount: true,
        error: null,
        purchaseUrl,
        manageUrl,
      };
    }
    return {
      connected: true,
      email,
      subscription: null,
      balance: null,
      noUdAccount: false,
      error: formatErrorMessage(rejectedReason),
      purchaseUrl,
      manageUrl,
    };
  }

  return {
    connected: true,
    email,
    subscription: subscriptionResult.value,
    balance: scopeAiCreditsBalanceToWorkOwner(balanceResult.value, owner),
    noUdAccount: false,
    error: null,
    purchaseUrl,
    manageUrl,
  };
}

export async function loadCanopyCloudEntitlements(
  scope?: AiCreditsScopeRequest,
): Promise<CanopyCloudEntitlementsState> {
  const {
    probe,
    modelLibrary,
    accountKey: modelLibraryAccountKey,
    workModelLibrary,
    ownerKey: modelLibraryOwnerKey,
  } = await probeEntitlementsWithModelLibrary(
    scope
      ? await resolveAiCreditsScopeOwner(scope, { askOnce: true })
      : undefined,
  );
  const contextualAccess = scope
    ? {
        workModelLibrary: workModelLibrary ?? ({ status: 'unknown' } as const),
        ...(modelLibraryOwnerKey ? { modelLibraryOwnerKey } : {}),
      }
    : {};
  if (!probe.resolved) {
    return {
      resolved: false,
      canDisableSharing: false,
      canRemoteControl: false,
      source: 'none',
      plan: null,
      trial: null,
      billingManageableOrg: null,
      displayPlan: null,
      billingPresentation: null,
      modelLibrary,
      modelLibraryAccountKey,
      ...contextualAccess,
    };
  }
  return {
    resolved: true,
    canDisableSharing: probe.canDisableSharing,
    canRemoteControl: probe.canRemoteControl,
    source: probe.source,
    plan: probe.plan,
    trial: probe.trial,
    billingManageableOrg: probe.billingManageableOrg,
    displayPlan: probe.displayPlan,
    billingPresentation: probe.billingPresentation,
    freeAccess: probe.freeAccess,
    modelLibrary,
    modelLibraryAccountKey,
    ...contextualAccess,
  };
}

export async function loadCanopyCloudMobileActivation(
  options: MobileActivationLoadOptions = {},
): Promise<MobileActivationState> {
  const probe = await probeMobileActivation(options);
  return probe.resolved
    ? {
        resolved: true,
        hasMobileActivation: probe.hasMobileActivation,
      }
    : { resolved: false, hasMobileActivation: false };
}

function noOrgSpendableCoverage(): OrgAiCreditsSpendable {
  return {
    hasSpendableHeadroom: false,
    hasBalanceNow: false,
    canReplenish: false,
    orgCreditPoolCapable: false,
    balanceCredits: 0,
    balanceUsd: 0,
    hasPaymentMethodOnFile: false,
    billingActive: false,
  };
}

async function probeOrgAiCreditsSpendable(
  orgExternalId: string,
): Promise<{ spendable: OrgAiCreditsSpendable; resolved: boolean }> {
  try {
    const spendable = await requestCanopyCloudJson<OrgAiCreditsSpendable>(
      `/api/v1/${BRAND.web.apiNamespace}/organizations/${orgExternalId}/billing/credits/spendable`,
    );
    return { spendable, resolved: true };
  } catch (error) {
    if (error instanceof CanopyCloudClientError && error.status === 404) {
      return { spendable: noOrgSpendableCoverage(), resolved: true };
    }
    return { spendable: noOrgSpendableCoverage(), resolved: false };
  }
}

export async function loadNativeAiCreditsAvailability(
  owner?: WorkOwner,
): Promise<NativeAiCreditsAvailability> {
  let pricingUrl: string;
  try {
    pricingUrl = `${getCanopyCloudBaseUrl()}/account/billing`;
  } catch (error) {
    if (!isCloudOffInLocalOnlyBuild(error)) throw error;
    return {
      personalEligible: false,
      inOrg: false,
      orgCreditPoolCovered: false,
      orgSpendable: false,
      pricingUrl: '',
    };
  }
  const uncovered = (opts?: {
    inconclusive?: boolean;
  }): NativeAiCreditsAvailability => ({
    personalEligible: false,
    inOrg: false,
    orgCreditPoolCovered: false,
    orgSpendable: false,
    pricingUrl,
    ...(opts?.inconclusive ? { inconclusive: true } : {}),
  });

  try {
    const account = toPublicCanopyCloudAccountState(
      await loadCanopyCloudAccount(),
    );
    if (!account.hasApiKey) {
      return uncovered();
    }

    const ownerOrganization =
      owner?.kind === 'organization'
        ? (account.organizations ?? []).find(
            (org) => org.id === owner.organizationId,
          )
        : undefined;
    const orgExternalIds = ownerOrganization ? [ownerOrganization.id] : [];
    const [credits, orgProbes] = await Promise.all([
      loadCanopyCloudAiCredits(owner),
      Promise.all(orgExternalIds.map((id) => probeOrgAiCreditsSpendable(id))),
    ]);
    const orgSpendables = orgProbes.map((probe) => probe.spendable);
    const orgReadsResolved = orgProbes.every((probe) => probe.resolved);
    const personalReadResolved = credits.error === null;
    const personalEligible = credits.balance?.eligible ?? false;
    const orgSpendable = orgSpendables.some(
      (spendable) => spendable.hasSpendableHeadroom,
    );
    const definitelyCovered = personalEligible || orgSpendable;
    const readsInconclusive =
      !definitelyCovered && !(orgReadsResolved && personalReadResolved);

    return {
      personalEligible,
      inOrg: orgExternalIds.length > 0,
      orgCreditPoolCovered: orgSpendables.some(
        (spendable) => spendable.orgCreditPoolCapable,
      ),
      orgSpendable,
      ...(ownerOrganization
        ? {
            ownerOrganization: {
              id: ownerOrganization.id,
              name: ownerOrganization.name,
            },
          }
        : {}),
      ...(ownerOrganization &&
      orgProbes[0]?.resolved &&
      orgProbes[0].spendable.orgCreditPoolCapable &&
      typeof orgProbes[0].spendable.balanceCredits === 'number' &&
      Number.isFinite(orgProbes[0].spendable.balanceCredits)
        ? {
            ownerOrganizationBalanceCredits:
              orgProbes[0].spendable.balanceCredits,
          }
        : {}),
      pricingUrl,
      ...(readsInconclusive ? { inconclusive: true } : {}),
    };
  } catch {
    return uncovered({ inconclusive: true });
  }
}

function parseAiCreditsScopeRequest(
  value: unknown,
): AiCreditsScopeRequest | null {
  if (value === undefined) return { kind: 'navigation' };
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Record<string, unknown>;
  if (candidate.kind === 'navigation') return { kind: 'navigation' };
  if (
    candidate.kind !== 'work' ||
    typeof candidate.projectId !== 'string' ||
    candidate.projectId.length === 0 ||
    (candidate.worktreeId !== undefined &&
      (typeof candidate.worktreeId !== 'string' ||
        candidate.worktreeId.length === 0)) ||
    (candidate.chatId !== undefined &&
      (typeof candidate.chatId !== 'string' ||
        candidate.chatId.length === 0)) ||
    (candidate.chatId !== undefined && candidate.worktreeId === undefined)
  ) {
    return null;
  }
  try {
    validateId(candidate.projectId, 'projectId');
    if (candidate.worktreeId !== undefined) {
      validateId(candidate.worktreeId, 'worktreeId');
    }
    if (candidate.chatId !== undefined) {
      validateId(candidate.chatId, 'chatId');
    }
  } catch {
    return null;
  }
  return {
    kind: 'work',
    projectId: candidate.projectId,
    ...(typeof candidate.worktreeId === 'string'
      ? { worktreeId: candidate.worktreeId }
      : {}),
    ...(typeof candidate.chatId === 'string'
      ? { chatId: candidate.chatId }
      : {}),
  };
}

function failedCanopyCloudStatus(
  error: string,
  secureStorageFailure?: SecureStorageFailure,
): CanopyServerStatus {
  return {
    authenticated: false,
    capabilities: [],
    missingCapabilities: [...REQUIRED_CANOPY_CLOUD_CAPABILITIES],
    account: null,
    organizations: [],
    teams: [],
    error,
    ...(secureStorageFailure ? { secureStorageFailure } : {}),
  };
}

async function readSavedRelayDeviceId(reason: string): Promise<string | null> {
  const { savedRelayDeviceId } =
    await import('../remote-control/electron-remote-control');
  try {
    return await savedRelayDeviceId();
  } catch (error) {
    process.stderr.write(
      `[settings] Could not read this computer's relay identity during ${reason}: ${error instanceof Error ? error.name : typeof error}\n`,
    );
    return null;
  }
}

async function bestEffortRevokeRelayDevice(
  entry: CanopyCloudAccountEntry | null,
  deviceId: string | null,
  reason: string,
): Promise<void> {
  if (entry === null || deviceId === null) return;
  try {
    await revokeDeviceRelayAccess(entry.apiKey, deviceId);
  } catch (error) {
    process.stderr.write(
      `[settings] Failed to revoke this computer's relay access during ${reason}: ${formatErrorMessage(error)}\n`,
    );
  }
}

async function bestEffortRevokeOAuthDesktopKey(
  entry: CanopyCloudAccountEntry | null,
  reason: string,
  relayDeviceId: string | null = null,
): Promise<void> {
  if (entry?.credentialSource !== 'oauth_desktop') {
    return;
  }

  try {
    await revokeCurrentOAuthDesktopKey(entry.apiKey, relayDeviceId);
  } catch (error) {
    process.stderr.write(
      `[settings] Failed to revoke ${CLOUD_DISPLAY_NAME} OAuth key during ${reason}: ${formatErrorMessage(error)}\n`,
    );
  }
}

let pendingOAuthPreparation: AbortController | null = null;

function awaitOAuthPreparation<T>(
  operation: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new OAuthLoginEndedError('cancelled'));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    void operation.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

async function restoreGuestSessionAfterDisconnect(): Promise<CanopyCloudAccountPublicState | null> {
  if (!guestSessionsAvailable()) return null;
  if (
    typeof __CANOPY_E2E__ !== 'undefined' &&
    __CANOPY_E2E__ &&
    process.env.CANOPY_E2E_GUEST_MODE === 'off'
  ) {
    return null;
  }
  try {
    const prefs = await readPreferencesFile();
    if (!prefs.guestConsentAcceptedAt) {
      if (!prefs.legalConsentAcceptedAt) {
        return null;
      }
      try {
        await writePreferencesFile({
          guestConsentAcceptedAt: prefs.legalConsentAcceptedAt,
          guestConsentTosVersion:
            prefs.legalConsentTosVersion ?? prefs.guestConsentTosVersion,
        });
      } catch (writeError) {
        process.stderr.write(
          `[settings] Failed to record guest consent from legal consent: ${formatErrorMessage(writeError)}\n`,
        );
      }
    }

    const { mintGuest } = await import('../canopy-cloud/guest-auth');
    const result = await mintGuest();
    if (result.status.capabilities.includes(MEMORY_SEARCH_CAPABILITY)) {
      await reprobeAndApplyCanopyCloudEnforcedSettings();
      result.account = toPublicCanopyCloudAccountState(
        await loadCanopyCloudAccount(),
      );
    }
    refreshFeatureFlagContextAfterSettingsChange(
      `${CLOUD_DISPLAY_NAME} guest fallback`,
    );
    return result.account;
  } catch (error) {
    process.stderr.write(
      `[settings] ${CLOUD_DISPLAY_NAME} guest fallback after disconnect failed: ${formatErrorMessage(error)}\n`,
    );
    return null;
  }
}

export async function disconnectCanopyCloudAccount(): Promise<CanopyCloudAccountPublicState> {
  let relayDeviceId: string | null = null;
  const clearResult = await clearCanopyCloudAccountUnlessGuest(
    async (persist) => {
      await persist();
      relayDeviceId = await readSavedRelayDeviceId('disconnect');
      await applyLocalCloudIdentityTeardown(`${CLOUD_DISPLAY_NAME} disconnect`);
    },
  );
  if (clearResult.status === 'guest-protected') {
    return toPublicCanopyCloudAccountState(clearResult.account);
  }
  const previousAccount = clearResult.previousAccount;
  if (previousAccount !== null)
    await trackSignOutRevocation(
      previousAccount.credentialSource === 'oauth_desktop'
        ? bestEffortRevokeOAuthDesktopKey(
            previousAccount,
            'disconnect',
            relayDeviceId,
          )
        : bestEffortRevokeRelayDevice(
            previousAccount,
            relayDeviceId,
            'disconnect',
          ),
    );
  const replacement = await loadCanopyCloudAccount();
  if (replacement !== null) return toPublicCanopyCloudAccountState(replacement);

  const guestState = await restoreGuestSessionAfterDisconnect();
  if (guestState) {
    return guestState;
  }

  return toPublicCanopyCloudAccountState(null);
}

async function applyLocalCloudIdentityTeardown(reason: string): Promise<void> {
  setModelGatewayEgressOrigins([]);
  invalidateMobileActivationCache();
  refreshFeatureFlagContextAfterSettingsChange(reason);
  await applyEnforcedSettings(toPublicCanopyCloudAccountState(null));
}

async function resetUnreadableCloudAccount(): Promise<ResetUnreadableCanopyCloudAccountResult> {
  const result = await resetUnreadableCanopyCloudAccount();
  if (result.status === 'reset' || !result.account.hasApiKey) {
    await applyLocalCloudIdentityTeardown(
      `${CLOUD_DISPLAY_NAME} unreadable credential reset`,
    );
  }
  return result;
}

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}

function credentialReadResult(
  result: StoredSecretReadResult<string>,
): string | CredentialReadFailure {
  if (result.status === 'ok') return result.value ?? '';
  if (result.status === 'error')
    return { success: false, error: "Couldn't read saved credentials." };
  return {
    success: false,
    error: 'Secure storage unavailable',
    secureStorageFailure: result.failure,
  };
}

function credentialStorageFailure(
  error: unknown,
): CredentialReadFailure | null {
  const secureStorageFailure = getSecureStorageFailure(error);
  return secureStorageFailure
    ? {
        success: false,
        error: 'Secure storage unavailable',
        secureStorageFailure,
      }
    : null;
}

function reportCredentialSaveFailure(
  store: 'github-pat' | 'linear-token',
  error: unknown,
  storageFailure: CredentialReadFailure | null,
): void {
  if (storageFailure?.secureStorageFailure) {
    reportSecureStorageFailure(store, storageFailure.secureStorageFailure);
    return;
  }
  reportMainAppError(classifySystemError(error), {
    source: `settings.${store}.save`,
  });
}

async function saveCredential(
  store: 'github-pat' | 'linear-token',
  save: () => Promise<void>,
): Promise<CredentialSaveResult> {
  try {
    await save();
  } catch (error) {
    const storageFailure = credentialStorageFailure(error);
    reportCredentialSaveFailure(store, error, storageFailure);
    return (
      storageFailure ?? { success: false, error: "Couldn't save credentials." }
    );
  }
  return { success: true };
}

async function saveGitHubPatAndReset(
  token: string,
): Promise<CredentialSaveResult> {
  const saved = await saveCredential('github-pat', async () => {
    try {
      await saveGitHubPat(token);
    } catch (error) {
      try {
        resetGitHubCredentialState();
      } catch {}
      throw error;
    }
  });
  if (!saved.success) return saved;
  resetGitHubCredentialState();
  refreshFeatureFlagContextAfterSettingsChange('GitHub token save');
  return saved;
}

async function loadGitHubPat(): Promise<string | CredentialReadFailure> {
  return credentialReadResult(await readStoredPatWithStatus());
}

let linearCredentialRevision = 0;

async function loadLinearCredentialPresence(): Promise<
  LinearCredentialPresence | CredentialReadFailure
> {
  const revision = linearCredentialRevision;
  const state = await readLinearCredentialPresenceOnDaemon();
  return state === 'unreadable'
    ? { success: false, error: "Couldn't read saved credentials." }
    : { success: true, stored: state === 'stored', revision };
}

const modelGatewayCredentialSaveQueues = new Map<string, Promise<void>>();
const modelGatewayCredentialSaveGenerations = new Map<string, number>();

function gatewayCredentialSaveGeneration(scope: string | null): number {
  return scope === null
    ? 0
    : (modelGatewayCredentialSaveGenerations.get(scope) ?? 0);
}

function advanceGatewayCredentialSaveGeneration(scope: string | null): void {
  if (scope !== null)
    modelGatewayCredentialSaveGenerations.set(
      scope,
      gatewayCredentialSaveGeneration(scope) + 1,
    );
}

export function enqueueModelGatewayCredentialSave<T>(
  organizationId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = modelGatewayCredentialSaveQueues.get(organizationId);
  const result = (previous ?? Promise.resolve())
    .catch(() => undefined)
    .then(operation);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  modelGatewayCredentialSaveQueues.set(organizationId, tail);
  void tail.finally(() => {
    if (modelGatewayCredentialSaveQueues.get(organizationId) === tail) {
      modelGatewayCredentialSaveQueues.delete(organizationId);
    }
  });
  return result;
}

async function readGatewayConnectionScope(
  organizationId: string,
  gatewayId?: string,
): Promise<string | null> {
  try {
    const account = await loadCanopyCloudAccount();
    const named =
      gatewayId === undefined ||
      gatewayId === defaultModelGatewayId(account, organizationId)
        ? undefined
        : gatewayId;
    return JSON.stringify([
      account?.account?.id.trim() ?? null,
      organizationId,
      ...(named ? [named] : []),
    ]);
  } catch {
    return null;
  }
}

async function observeGatewayConnection(
  organizationId: string,
  scope: string | null,
  fingerprint: string | null,
  via: 'read' | 'in_app',
  baselineOnly = false,
  readGeneration?: number,
  gatewayId?: string,
): Promise<void> {
  if (
    scope === null ||
    scope !== (await readGatewayConnectionScope(organizationId, gatewayId)) ||
    (readGeneration !== undefined &&
      readGeneration !== gatewayCredentialSaveGeneration(scope))
  )
    return;
  observeProviderConnection({
    provider: 'model_gateway',
    connectionMethod: 'api_key',
    via,
    baselineOnly,
    scope,
    fingerprint,
  });
}

interface ModelGatewayCredentialSaveOptions {
  signal?: AbortSignal;
  beforeSave?: () => Promise<void>;
  expectedAccountId?: string;
}

export function saveModelGatewayCredentialInOrder(
  input: ModelGatewayCredentialInput,
  options: ModelGatewayCredentialSaveOptions = {},
): Promise<ModelGatewayCredentialSaveRun> {
  return runModelGatewayCredentialSave(input, options.signal, () =>
    saveModelGatewayCredentialInCustody(input, options),
  );
}

const GATEWAY_VERDICT_TEXT = {
  invalid: 'The gateway URL is invalid.',
  unauthorized: 'The gateway rejected this API key.',
  unreachable: 'Unable to reach the AI gateway.',
} as const;

async function saveModelGatewayCredentialInCustody(
  input: ModelGatewayCredentialInput,
  options: ModelGatewayCredentialSaveOptions,
): Promise<ModelGatewayCredentialSaveSettlement> {
  options.signal?.throwIfAborted();
  if (
    !ModelGatewayCredentialSaveParamsSchema.shape.organizationId.safeParse(
      input.organizationId,
    ).success
  ) {
    await modelGatewayCustodyAccount(input.organizationId);
    throw new GatewayCredentialAuthorizationUnavailableError();
  }
  const { gatewayId } = input;
  const authorized = await authorizeModelGatewayCustodySave(
    input.organizationId,
    input.baseUrl,
    gatewayId,
  );
  if (
    options.expectedAccountId !== undefined &&
    authorized.authorizedAccountId !== options.expectedAccountId
  )
    throw new GatewayCredentialAccountChangedError('Gateway account changed');
  const account = {
    expectedAccountId:
      options.expectedAccountId === undefined ||
      options.expectedAccountId === LOCAL_MODEL_GATEWAY_ACCOUNT_ID
        ? authorized.expectedAccountId
        : options.expectedAccountId,
  };
  const scope = await readGatewayConnectionScope(
    input.organizationId,
    gatewayId,
  );
  const readGeneration = gatewayCredentialSaveGeneration(scope);
  try {
    const previous = await readModelGatewayCustodyStatus(
      input.organizationId,
      undefined,
      gatewayId,
    );
    await observeGatewayConnection(
      input.organizationId,
      scope,
      previous.connectionFingerprint ?? null,
      'read',
      previous.validated === undefined,
      readGeneration,
      gatewayId,
    );
  } catch {}
  const apiKey = input.apiKey.trim();
  if (apiKey) {
    await options.beforeSave?.();
    options.signal?.throwIfAborted();
    const current = await authorizeModelGatewayCustodySave(
      input.organizationId,
      input.baseUrl,
      gatewayId,
    );
    if (
      current.authorizedAccountId !== authorized.authorizedAccountId ||
      current.expectedAccountId !== authorized.expectedAccountId
    )
      throw new GatewayCredentialAccountChangedError('Gateway account changed');
    options.signal?.throwIfAborted();
  }
  const result = await saveModelGatewayCredentialInDaemon(
    {
      ...account,
      organizationId: input.organizationId,
      baseUrl: input.baseUrl,
      apiKey: input.apiKey,
      ...(gatewayId ? { gatewayId } : {}),
      ...(input.kind === undefined ? {} : { kind: input.kind }),
    },
    undefined,
    apiKey ? options.signal : undefined,
  ).catch((error: unknown) => {
    throw legacyModelGatewayCustodyError(error);
  });
  if (result.action === 'notSaved')
    return {
      result,
      legacy: {
        valid: false,
        error: result.validation.valid
          ? null
          : GATEWAY_VERDICT_TEXT[result.validation.errorKind],
      },
    };
  advanceGatewayCredentialSaveGeneration(scope);
  const normalizedBaseUrl =
    normalizeModelGatewayBaseUrl(input.baseUrl) ?? input.baseUrl;
  await observeGatewayConnection(
    input.organizationId,
    scope,
    result.action === 'saved'
      ? modelGatewayConnectionFingerprint(normalizedBaseUrl, apiKey)
      : null,
    'in_app',
    false,
    undefined,
    gatewayId,
  );
  await afterModelGatewayCredentialChanged(input.organizationId, gatewayId);
  return {
    result,
    legacy:
      result.action === 'saved'
        ? { valid: true, error: null }
        : { valid: false, error: null },
  };
}

export async function afterModelGatewayCredentialChanged(
  organizationId: string,
  gatewayId?: string,
): Promise<void> {
  try {
    if (await refreshPersonalGatewayKey()) broadcastModelRegistryUpdated();
  } catch {}
  try {
    await invalidateModelGatewaySessions(
      organizationId,
      'model-gateway-credential-changed',
      {
        activeTurnPolicy: 'preserve',
        ...(gatewayId ? { gatewayId } : {}),
      },
    );
  } catch (error) {
    process.stderr.write(
      `[settings] Failed to invalidate model gateway sessions after save: ${error instanceof Error ? error.name : 'unknown'}\n`,
    );
  }
}

const CUSTODY_CLEAR_OUTCOMES = {
  cleared: 'cleared',
  nothingToClear: 'nothing-to-clear',
  unauthorized: 'unauthorized',
} as const;

async function clearModelGatewayCredentialInCustody(
  organizationId: string,
  expectedAccountId: string,
  gatewayId: string | undefined,
): Promise<'cleared' | 'nothing-to-clear' | 'unauthorized'> {
  try {
    const { outcome } = await clearModelGatewayCredentialInDaemon({
      scope: 'gateway',
      expectedAccountId,
      organizationId,
      ...(gatewayId ? { gatewayId } : {}),
    });
    return CUSTODY_CLEAR_OUTCOMES[outcome];
  } catch (error) {
    const legacy = legacyModelGatewayCustodyError(error);
    if (legacy instanceof GatewayCredentialAccountChangedError)
      return 'unauthorized';
    throw legacy;
  }
}

export async function clearModelGatewayCredentialForRemovedGateway(
  organizationId: string,
  expectedAccountId: string,
  staleBaseUrlFingerprint?: string,
  gateway?: RemovedModelGateway,
): Promise<boolean> {
  return (
    (await clearRemovedModelGatewayKeys(
      organizationId,
      expectedAccountId,
      staleBaseUrlFingerprint,
      gateway,
    )) !== 'unauthorized'
  );
}

class ScopedClearCurrentError extends Error {}

interface RemovedModelGateway {
  gatewayId: string;
  wasDefault?: boolean;
  removed?: boolean;
}

export async function clearRemovedModelGatewayKeys(
  organizationId: string,
  expectedAccountId: string,
  staleBaseUrlFingerprint?: string,
  gateway?: RemovedModelGateway,
  stillStale?: () => Promise<boolean>,
): Promise<'cleared' | 'kept' | 'current' | 'unauthorized'> {
  const gatewayId = gateway?.gatewayId;
  const beforeSend =
    stillStale &&
    (async (): Promise<void> => {
      if (!(await stillStale())) throw new ScopedClearCurrentError();
    });
  return enqueueModelGatewayCredentialSave(organizationId, async () => {
    const scoped =
      gateway?.removed === true || staleBaseUrlFingerprint !== undefined;
    if (scoped && stillStale && !(await stillStale())) return 'current';
    try {
      return await clearRemovedKeysInOrder();
    } catch (error) {
      if (error instanceof ScopedClearCurrentError) return 'current';
      throw error;
    }
  });

  async function clearRemovedKeysInOrder(): Promise<
    'cleared' | 'kept' | 'unauthorized'
  > {
    if (gateway?.removed) {
      const scope = await readGatewayConnectionScope(organizationId, gatewayId);
      const cleared =
        (
          await withLegacyGatewayErrors(() =>
            clearModelGatewayCredentialInDaemon(
              {
                scope: 'removedGateway',
                accountId: expectedAccountId,
                organizationId,
                gatewayId: gateway.gatewayId,
              },
              undefined,
              beforeSend,
            ),
          )
        ).outcome === 'cleared';
      if (cleared) advanceGatewayCredentialSaveGeneration(scope);
      if (!cleared) return 'kept';
    } else if (staleBaseUrlFingerprint !== undefined) {
      const endpoint = {
        accountId: expectedAccountId,
        organizationId,
        baseUrlFingerprint: staleBaseUrlFingerprint,
        ...(gateway
          ? { gatewayId: gateway.gatewayId, wasDefault: gateway.wasDefault }
          : {}),
      };
      const cleared =
        (
          await withLegacyGatewayErrors(() =>
            clearModelGatewayCredentialInDaemon(
              { scope: 'endpoint', ...endpoint },
              undefined,
              beforeSend,
            ),
          )
        ).outcome === 'cleared';
      if (!cleared) return 'kept';
    } else {
      const scope = await readGatewayConnectionScope(organizationId, gatewayId);
      const result = await clearModelGatewayCredentialInCustody(
        organizationId,
        expectedAccountId,
        gatewayId,
      );
      if (result === 'unauthorized') {
        logMainProcessWarn(
          '[settings] Skipped removed AI gateway key clear for an unauthorized account',
          { organizationId },
        );
        return 'unauthorized';
      }
      advanceGatewayCredentialSaveGeneration(scope);
      if (result === 'nothing-to-clear') return 'cleared';
    }
    await afterModelGatewayCredentialChanged(organizationId, gatewayId);
    broadcastModelGatewayCredentialChanged(organizationId, gatewayId);
    return 'cleared';
  }
}

export function broadcastModelGatewayCredentialChanged(
  organizationId: string,
  gatewayId?: string,
): void {
  if (gatewayId)
    sendToAllWindows(
      IPC_CHANNELS.modelGatewayCredentialChanged,
      organizationId,
      gatewayId,
    );
  else
    sendToAllWindows(
      IPC_CHANNELS.modelGatewayCredentialChanged,
      organizationId,
    );
}

export function startModelGatewayCustodyKeyChangeBroadcasts(): () => void {
  return subscribeModelGatewayCustodyKeyChanges(
    (organizationId) => {
      broadcastModelGatewayCredentialChanged(organizationId);
    },
    async () => {
      if (await refreshPersonalGatewayKey()) broadcastModelRegistryUpdated();
    },
  );
}

async function isModelGatewayNotUsedOnThisComputer(
  organizationId: string,
): Promise<boolean> {
  return (
    !(await isModelGatewayUsedOnThisComputer(organizationId).catch(
      () => false,
    )) &&
    !getCurrentModelGatewayIndex().byOrganization.has(
      normalizeUuid(organizationId) ?? organizationId,
    )
  );
}

async function loadModelGatewayCredentialStateInCustody(
  organizationId: string,
  expectedBaseUrl: string | undefined,
  gatewayId: string | undefined,
  scope: string | null,
  readGeneration: number,
): Promise<ModelGatewayCredentialState> {
  let status: Awaited<ReturnType<typeof readModelGatewayCustodyStatus>> | null =
    null;
  let notUsedOnThisComputer = false;
  let secureStorageFailure: SecureStorageFailure | null = null;
  try {
    status = await readModelGatewayCustodyStatus(
      organizationId,
      expectedBaseUrl,
      gatewayId,
    );
    notUsedOnThisComputer =
      await isModelGatewayNotUsedOnThisComputer(organizationId);
    await observeGatewayConnection(
      organizationId,
      scope,
      status.connectionFingerprint ?? null,
      'read',
      status.validated === undefined,
      readGeneration,
      gatewayId,
    );
  } catch (error) {
    secureStorageFailure = getSecureStorageFailure(error);
    if (
      !secureStorageFailure &&
      !(error instanceof GatewayCredentialStorageUnavailableError)
    )
      throw error;
  }
  const keyStatus: ModelGatewayKeyStatus = status?.hasKey
    ? {
        hasKey: true,
        apiKey: 'present',
        maskedSuffix: status.maskedSuffix ?? '…',
      }
    : { hasKey: false, apiKey: '' };
  return {
    ...keyStatus,
    organizationId,
    ...(gatewayId ? { gatewayId } : {}),
    baseUrlAtSave: status?.baseUrlAtSave ?? '',
    updatedAt: status?.updatedAt,
    lastValidatedAt: status?.lastValidatedAt,
    lastError: status?.lastError,
    storageAvailable:
      secureStorageFailure === null ||
      isModelGatewayCredentialStorageAvailable(),
    ...(status?.keyForOtherUrl ? { keyForOtherUrl: true } : {}),
    ...(notUsedOnThisComputer ? { notUsedOnThisComputer: true } : {}),
    ...(secureStorageFailure ? { secureStorageFailure } : {}),
  };
}

function assertTokenIsText(token: string): void {
  issueTrackerCredentialWriteOf(token);
}

async function saveLinearToken(token: string): Promise<void> {
  assertTokenIsText(token);
  try {
    await saveLinearTokenOnDaemon(token);
  } finally {
    linearCredentialRevision += 1;
  }
}

export async function saveCanopyCloudApiKeyForWindow(request: {
  apiKey: string;
}): Promise<{
  status: CanopyServerStatus;
  account: CanopyCloudAccountPublicState;
}> {
  const previousRead = await readCanopyCloudAccountWithStatus();
  if (previousRead.status !== 'ok') {
    if (!previousRead.secureStorageFailure) throw previousRead.error;
    return {
      status: failedCanopyCloudStatus(
        CANOPY_CLOUD_STORAGE_UNAVAILABLE_ERROR,
        previousRead.secureStorageFailure,
      ),
      account: toPublicCanopyCloudAccountState(
        null,
        previousRead.status,
        previousRead.secureStorageFailure,
      ),
    };
  }
  const previousAccount = previousRead.entry;
  const previousPublic = toPublicCanopyCloudAccountState(previousAccount);
  const apiKey = String(request?.apiKey ?? '').trim();
  if (!apiKey) {
    return {
      status: failedCanopyCloudStatus(
        `${CLOUD_DISPLAY_NAME} API key is required.`,
      ),
      account: previousPublic,
    };
  }

  if (!previousPublic.storageAvailable) {
    let secureStorageFailure: SecureStorageFailure | null = null;
    try {
      assertCanopyCloudStorageAvailable();
    } catch (error) {
      secureStorageFailure = getSecureStorageFailure(error);
      if (!secureStorageFailure) throw error;
    }
    return {
      status: failedCanopyCloudStatus(
        CANOPY_CLOUD_STORAGE_UNAVAILABLE_ERROR,
        secureStorageFailure ?? undefined,
      ),
      account: {
        ...previousPublic,
        ...(secureStorageFailure ? { secureStorageFailure } : {}),
      },
    };
  }

  if (isGuestAccount(previousAccount)) {
    return {
      status: failedCanopyCloudStatus(GUEST_MANUAL_KEY_REPLACEMENT_ERROR),
      account: previousPublic,
    };
  }

  const status = await probeCanopyCloud(apiKey);
  if (
    !status.authenticated ||
    !status.account ||
    status.missingCapabilities.length > 0
  ) {
    return {
      status,
      account: previousPublic,
    };
  }

  const now = new Date().toISOString();
  const nextAccount: CanopyCloudAccountEntry = {
    apiKey,
    authMode: 'api_key',
    credentialSource: 'manual',
    capabilities: status.capabilities,
    ...(status.memorySearchOrganizationExternalId
      ? {
          memorySearchOrganizationExternalId:
            status.memorySearchOrganizationExternalId,
        }
      : {}),
    ...(status.memorySearchOrganizationExternalIds
      ? {
          memorySearchOrganizationExternalIds:
            status.memorySearchOrganizationExternalIds,
        }
      : {}),
    ...(status.personalOrganizationId
      ? { personalOrganizationId: status.personalOrganizationId }
      : {}),
    ...modelGatewayAccountFields(status),
    ...(status.personalModelGatewayEnforcementUnavailable
      ? { personalModelGatewayEnforcementUnavailable: true }
      : {}),
    account: status.account,
    organizations: status.organizations,
    teams: status.teams,
    ...(status.enforcedSettings
      ? { enforcedSettings: status.enforcedSettings }
      : {}),
    telemetryEnforcementUnavailable:
      status.telemetryEnforcementUnavailable === true,
    modelGatewayEnforcementUnavailable:
      status.modelGatewayEnforcementUnavailable === true,
    ...(status.orgBillingStates
      ? { orgBillingStates: status.orgBillingStates }
      : {}),
    createdAt: previousAccount?.createdAt ?? now,
    updatedAt: now,
  };
  let saveResult: Awaited<ReturnType<typeof saveManualCanopyCloudAccount>>;
  try {
    saveResult = await saveManualCanopyCloudAccount(
      nextAccount,
      previousAccount,
    );
  } catch (error) {
    const secureStorageFailure = getSecureStorageFailure(error);
    if (!secureStorageFailure) throw error;
    return {
      status: failedCanopyCloudStatus(
        CANOPY_CLOUD_STORAGE_UNAVAILABLE_ERROR,
        secureStorageFailure ?? undefined,
      ),
      account: {
        ...previousPublic,
        storageAvailable: getSecretStoragePolicy().isWriteAvailable(),
        secureStorageFailure,
      },
    };
  }
  if (saveResult.status === 'guest-protected') {
    return {
      status: failedCanopyCloudStatus(GUEST_MANUAL_KEY_REPLACEMENT_ERROR),
      account: toPublicCanopyCloudAccountState(saveResult.account),
    };
  }
  if (saveResult.status === 'superseded') {
    return {
      status: failedCanopyCloudStatus(SUPERSEDED_MANUAL_KEY_SAVE_ERROR),
      account: toPublicCanopyCloudAccountState(saveResult.account),
    };
  }
  const savedEntry = saveResult.entry;
  invalidateMobileActivationCache();
  await bestEffortRevokeOAuthDesktopKey(
    saveResult.previousAccount,
    'manual save',
  );
  refreshFeatureFlagContextAfterSettingsChange(`${CLOUD_DISPLAY_NAME} save`);

  const publicAccount = toPublicCanopyCloudAccountState(savedEntry);
  await applyEnforcedSettings(publicAccount);

  return {
    status,
    account: publicAccount,
  };
}

export async function startCanopyCloudOAuthLoginForWindow(): Promise<{
  status: CanopyServerStatus;
  account: CanopyCloudAccountPublicState;
  guestDataMerged?: boolean;
}> {
  const result = await runCanopyCloudSignInForWindow({ method: 'browser' });
  if (result.outcome !== 'signed_in') {
    throw new Error('OAuth login did not complete.');
  }
  return {
    status: result.status,
    account: result.account,
    ...(result.guestDataMerged === undefined
      ? {}
      : { guestDataMerged: result.guestDataMerged }),
  };
}

let twoFactorSignInPreviousAccount: CanopyCloudAccountEntry | null = null;

export async function runCanopyCloudSignInForWindow(
  request: CanopyCloudSignInRequest,
): Promise<CanopyCloudSignInResult> {
  if (!accountSignInStepSignsIn(request)) {
    const { runCanopyCloudDirectStep } =
      await import('../canopy-cloud/oauth-login');
    return runCanopyCloudDirectStep(request);
  }
  const preparation = new AbortController();
  pendingOAuthPreparation?.abort();
  pendingOAuthPreparation = preparation;
  const { signal } = preparation;
  let releaseGuestMints: (() => void) | undefined;
  try {
    const guestAuth = await awaitOAuthPreparation(
      import('../canopy-cloud/guest-auth'),
      signal,
    );
    signal.throwIfAborted();
    const guestMintBarrier = guestAuth.pauseGuestMintsForRealSignIn();
    releaseGuestMints = guestMintBarrier.release;
    try {
      await awaitOAuthPreparation(
        Promise.resolve(guestMintBarrier.activeGuestMint),
        signal,
      );
    } catch (error) {
      signal.throwIfAborted();
      process.stderr.write(
        `[settings] Failed to settle in-flight ${CLOUD_DISPLAY_NAME} guest mint before OAuth (continuing): ${formatErrorMessage(error)}\n`,
      );
    }

    signal.throwIfAborted();
    const previousRead = await awaitOAuthPreparation(
      readCanopyCloudAccountWithStatus(),
      signal,
    );
    if (previousRead.status !== 'ok') {
      if (!previousRead.secureStorageFailure) throw previousRead.error;
      return {
        outcome: 'signed_in',
        status: failedCanopyCloudStatus(
          CANOPY_CLOUD_STORAGE_UNAVAILABLE_ERROR,
          previousRead.secureStorageFailure,
        ),
        account: toPublicCanopyCloudAccountState(
          null,
          previousRead.status,
          previousRead.secureStorageFailure,
        ),
      };
    }
    const previousAccount =
      request.method === 'two-factor' && twoFactorSignInPreviousAccount
        ? twoFactorSignInPreviousAccount
        : previousRead.entry;
    if (request.method !== 'two-factor') twoFactorSignInPreviousAccount = null;
    signal.throwIfAborted();
    assertCanopyCloudStorageAvailable();
    let guestLinkTicket: string | null = null;
    const guestApiKey = isGuestAccount(previousAccount)
      ? previousAccount?.apiKey
      : undefined;
    if (guestApiKey && request.method !== 'two-factor') {
      try {
        guestLinkTicket = await awaitOAuthPreparation(
          requestGuestLinkTicketInDaemon(guestApiKey),
          signal,
        );
      } catch (error) {
        signal.throwIfAborted();
        process.stderr.write(
          `[settings] Failed to mint ${CLOUD_DISPLAY_NAME} guest link ticket (continuing without merge): ${formatErrorMessage(error)}\n`,
        );
      }
    }
    const oauth = await awaitOAuthPreparation(
      import('../canopy-cloud/oauth-login'),
      signal,
    );
    signal.throwIfAborted();
    if (pendingOAuthPreparation === preparation) {
      pendingOAuthPreparation = null;
    }
    const response =
      request.method === 'browser'
        ? await oauth.startCanopyCloudSignIn({ guestLinkTicket })
        : request.method === 'provider'
          ? await oauth.startCanopyCloudSignIn({
              guestLinkTicket,
              provider: request.provider,
            })
          : request.method === 'two-factor'
            ? await oauth.completeCanopyCloudTwoFactor(request.code)
            : await oauth.runCanopyCloudDirectStep(request, {
                guestLinkTicket,
              });
    if (response.outcome === 'two_factor_required') {
      twoFactorSignInPreviousAccount = previousAccount;
    }
    if (response.outcome !== 'signed_in') {
      return response;
    }
    twoFactorSignInPreviousAccount = null;
    invalidateMobileActivationCache();
    if (response.guestDataMerged === false) {
      reportMainAppError(
        createAppError('external.service_unavailable', {
          source: 'canopy-cloud.guest-merge.not-merged',
        }),
      );
    }
    if (response.guestDataMerged === true) {
      await rebindLedgerGuestScopes(
        previousAccount?.account?.id ?? '',
        response.account.account?.id ?? '',
      );
    }
    void revokeReplacedDesktopKeyInDaemon(previousAccount, 'OAuth login');
    refreshFeatureFlagContextAfterSettingsChange(
      `${CLOUD_DISPLAY_NAME} OAuth login`,
    );
    return response;
  } catch (error) {
    const secureStorageFailure = getSecureStorageFailure(error);
    if (!secureStorageFailure) throw error;
    const account = await loadCanopyCloudAccountPublicState();
    return {
      outcome: 'signed_in',
      status: failedCanopyCloudStatus(
        CANOPY_CLOUD_STORAGE_UNAVAILABLE_ERROR,
        secureStorageFailure,
      ),
      account: { ...account, secureStorageFailure },
    };
  } finally {
    if (pendingOAuthPreparation === preparation) {
      pendingOAuthPreparation = null;
    }
    releaseGuestMints?.();
  }
}

export async function getCanopyCloudSignInMethodsForWindow(): Promise<CanopyCloudSignInMethods> {
  const { fetchCanopyCloudSignInMethods } =
    await import('../canopy-cloud/oauth-login');
  return fetchCanopyCloudSignInMethods();
}

export async function cancelCanopyCloudOAuthLoginForWindow(): Promise<void> {
  pendingOAuthPreparation?.abort();
  const { cancelCanopyCloudOAuthLogin } =
    await import('../canopy-cloud/oauth-login');
  cancelCanopyCloudOAuthLogin();
}

export async function validateCanopyCloudApiKeyForWindow(
  request: { apiKey?: string },
  route: CredentialValidateRoute = desktopCredentialValidateRoute(),
): Promise<CanopyServerStatus> {
  const status = await validateCanopyCloudApiKey(request, route);
  if (status.authenticated) {
    refreshFeatureFlagContextAfterSettingsChange(
      `${CLOUD_DISPLAY_NAME} validation`,
    );
  }
  return status;
}

export function registerSettingsHandlers(runtime: {
  dispatcher: CoreIntegrationDispatcher;
  resolveCaller: DesktopIpcCallerResolver;
}): void {
  initializeGitHubPatEnvRuntime();
  registerIpcHandler(
    IPC_CHANNELS.settingsClaudeAuthStatus,
    async (
      _event,
      options?: { forceRefresh?: boolean },
    ): Promise<AgentProviderAuthStatus> =>
      readClaudeSettingsAuthStatus({
        forceRefresh: options?.forceRefresh,
      }),
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsCodexAuthStatus,
    async (
      _event,
      options?: { forceRefresh?: boolean },
    ): Promise<AgentProviderAuthStatus> =>
      readCodexSettingsAuthStatus({ forceRefresh: options?.forceRefresh }),
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsProviderCarryover,
    async (_event, provider: unknown): Promise<ProviderCarryoverSummary> =>
      (
        await import('../canopy-runtime/daemon-provider-carryover-route')
      ).readProviderCarryoverFromDaemon(provider),
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsGitHubCliStatus,
    async (event): Promise<GitHubCliStatus> => {
      runtime.resolveCaller(event);
      return getGitHubCliStatus();
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsStarSourceRepository,
    async (event): Promise<StarSourceRepositoryResult> =>
      starSourceRepository(runtime.dispatcher, runtime.resolveCaller(event)),
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsGitHubPermissions,
    async (
      _event,
      request: GitHubPermissionsRequest,
    ): Promise<GitHubPermissionsStatus> => {
      const source = request?.source;
      if (source !== 'pat' && source !== 'oauth' && source !== 'any') {
        throw new Error(`Invalid github-permissions source: ${String(source)}`);
      }
      return probeGitHubPermissions(source);
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsLoadGitHubPat,
    async (): Promise<string | CredentialReadFailure> => loadGitHubPat(),
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsSaveGitHubPat,
    (_event, token: string): Promise<CredentialSaveResult> =>
      saveGitHubPatAndReset(token),
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsRefreshGitHubCredentials,
    async (event): Promise<void> =>
      unwrapGitHubCredentialStateResetOutcome(
        await captureGitHubCredentialStateReset({
          reset: resetGitHubCredentialState,
          resolveToken: resolveGitHubToken,
          resume: async () => {
            const { resumeChatsAfterGitHubLogin } =
              await import('../lib/auth-failure-resume');
            await resumeChatsAfterGitHubLogin({
              getWindow: () =>
                event?.sender
                  ? BrowserWindow.fromWebContents(event.sender)
                  : null,
            });
          },
        }),
      ),
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsLoadLinearToken,
    async (): Promise<LinearCredentialPresence | CredentialReadFailure> =>
      loadLinearCredentialPresence(),
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsSaveLinearToken,
    (_event, token: string): Promise<CredentialSaveResult> =>
      saveCredential('linear-token', () => saveLinearToken(token)),
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsValidateLinearToken,
    async (event, token?: unknown): Promise<LinearStatus> =>
      token === undefined
        ? validateStoredLinearTokenForIpc(runtime.resolveCaller(event))
        : validateLinearTokenForIpc(
            runtime.dispatcher,
            runtime.resolveCaller(event),
            typeof token === 'string' ? token : '',
          ),
  );

  registerIpcHandler(
    IPC_CHANNELS.modelGatewayLoadCredential,
    async (
      _event,
      organizationId: string,
      expectedBaseUrl?: string,
      gatewayIdInput?: unknown,
    ): Promise<ModelGatewayCredentialState> => {
      if (
        expectedBaseUrl !== undefined &&
        !normalizeModelGatewayBaseUrl(expectedBaseUrl)
      ) {
        throw new Error('Invalid AI gateway endpoint.');
      }
      const gatewayId =
        gatewayIdInput === undefined || gatewayIdInput === null
          ? undefined
          : (normalizeUuid(gatewayIdInput) ?? undefined);
      if (gatewayIdInput != null && gatewayId === undefined)
        throw new Error('Invalid AI gateway.');
      const scope = await readGatewayConnectionScope(organizationId, gatewayId);
      const readGeneration = gatewayCredentialSaveGeneration(scope);
      return loadModelGatewayCredentialStateInCustody(
        organizationId,
        expectedBaseUrl,
        gatewayId,
        scope,
        readGeneration,
      );
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.modelGatewayValidateCredential,
    async (
      event,
      input: ModelGatewayCredentialInput,
    ): Promise<ModelGatewayCredentialValidation> =>
      validateModelGatewayCredentialForIpc(
        {
          dispatcher: () => runtime.dispatcher,
          caller: () => runtime.resolveCaller(event),
        },
        input,
      ),
  );

  registerIpcHandler(
    IPC_CHANNELS.modelGatewaySaveCredential,
    async (
      _event,
      rawInput: ModelGatewayCredentialInput,
    ): Promise<ModelGatewayCredentialValidation> => {
      const gatewayId =
        rawInput.gatewayId === undefined
          ? undefined
          : (normalizeUuid(rawInput.gatewayId) ?? undefined);
      if (rawInput.gatewayId !== undefined && gatewayId === undefined)
        throw new Error('Invalid AI gateway.');
      const input: ModelGatewayCredentialInput = {
        organizationId: rawInput.organizationId,
        baseUrl: rawInput.baseUrl,
        apiKey: rawInput.apiKey,
        ...(rawInput.kind === undefined ? {} : { kind: rawInput.kind }),
        ...(gatewayId ? { gatewayId } : {}),
      };
      return enqueueModelGatewayCredentialSave(
        input.organizationId,
        async () => {
          try {
            return await withProviderConnectionAttempt(
              'model_gateway',
              'api_key',
              undefined,
              async () =>
                legacyModelGatewayCredentialSave(
                  await saveModelGatewayCredentialInOrder(input),
                ),
            );
          } catch (error) {
            const secureStorageFailure = getSecureStorageFailure(error);
            if (!secureStorageFailure) throw error;
            return {
              valid: false,
              error: formatErrorMessage(error),
              secureStorageFailure,
            };
          }
        },
      );
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsLoadCanopyCloudAccount,
    async (): Promise<CanopyCloudAccountPublicState> =>
      loadCanopyCloudAccountPublicState(),
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsGetCanopyCloudBaseUrl,
    (): string | null =>
      getCanopyCloudBaseUrlInDaemon(() => {
        try {
          return getCanopyCloudBaseUrl();
        } catch {
          return null;
        }
      }),
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsOpenAuthenticatedCloudPage,
    async (
      _event,
      value: unknown,
    ): Promise<boolean | AuthenticatedCloudPageResult> =>
      typeof value === 'string'
        ? openAuthenticatedCloudPage(value)
        : openAuthenticatedCloudPageRequest(value),
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsLoadCanopyCloudAiCredits,
    async (_event, value?: unknown): Promise<CanopyCloudAiCreditsState> => {
      const scope = parseAiCreditsScopeRequest(value);
      const owner = scope
        ? await resolveAiCreditsScopeOwner(scope, { askOnce: true })
        : undefined;
      return loadCanopyCloudAiCredits(owner);
    },
  );

  const libraryWatches = new Map<string, () => void>();
  registerIpcHandler(
    IPC_CHANNELS.modelLibraryWatch,
    async (event, watchId: unknown, value?: unknown): Promise<void> => {
      if (typeof watchId !== 'string' || watchId.length > 128)
        throw new Error('Invalid access watch');
      validateId(watchId, 'watchId');
      const scope = parseAiCreditsScopeRequest(value);
      if (!scope) throw new Error('Invalid access scope');
      const key = `${event.sender.id}|${watchId}`;
      if (
        libraryWatches.has(key) ||
        Array.from(libraryWatches.keys()).filter((candidate) =>
          candidate.startsWith(`${event.sender.id}|`),
        ).length >= 100
      )
        throw new Error('Access watch limit reached');
      let active = true;
      let stop: (() => void) | undefined;
      const close = (): void => {
        active = false;
        stop?.();
        libraryWatches.delete(key);
        event.sender.removeListener('destroyed', close);
      };
      libraryWatches.set(key, close);
      event.sender.once('destroyed', close);
      try {
        const owner = await resolveAiCreditsScopeOwner(scope, {
          askOnce: true,
        });
        if (!active) return;
        if (!owner) {
          close();
          return;
        }
        stop = await subscribeModelLibraryAccess(
          owner,
          (credentialsChanged): void => {
            if (active && !event.sender.isDestroyed())
              sendToWebContents(
                event.sender,
                IPC_CHANNELS.modelLibraryChanged,
                watchId,
                credentialsChanged,
              );
          },
        );
        if (!active) stop();
      } catch (error) {
        close();
        if (isCloudOffInLocalOnlyBuild(error)) return;
        throw error;
      }
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.modelLibraryUnwatch,
    (event, watchId: unknown): void => {
      if (typeof watchId === 'string')
        libraryWatches.get(`${event.sender.id}|${watchId}`)?.();
    },
  );
  registerIpcHandler(
    IPC_CHANNELS.settingsLoadCanopyCloudEntitlements,
    async (_event, value?: unknown): Promise<CanopyCloudEntitlementsState> =>
      loadCanopyCloudEntitlements(
        parseAiCreditsScopeRequest(value) ?? undefined,
      ),
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsLoadCloudReleaseNotes,
    async (_event, version: unknown) => loadCloudReleaseNotes(version),
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsLoadCloudDigestPreferences,
    async (): Promise<CloudDigestPreferencesState> =>
      loadCloudDigestPreferences(),
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsSaveCloudDigestPreferences,
    async (
      _event,
      preferences: CloudDigestPreferences,
    ): Promise<CloudDigestPreferencesState> => {
      const parsed = parseDigestPreferences(preferences);
      if (!parsed) {
        return {
          available: true,
          resolved: false,
          preferences: DEFAULT_DIGEST_PREFERENCES,
        };
      }
      return saveCloudDigestPreferences(parsed);
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsLoadInstallUpdateEmailPreference,
    async (): Promise<InstallUpdateEmailPreference> =>
      loadInstallUpdateEmailPreference(),
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsSaveInstallUpdateEmailPreference,
    async (
      _event,
      preference: unknown,
    ): Promise<InstallUpdateEmailPreference> => {
      const parsed = parseInstallUpdateEmailPreference(preference);
      if (!parsed) {
        throw new Error('Invalid install update email preference.');
      }
      return saveInstallUpdateEmailPreference(parsed);
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsLoadArtifactShareEmailPreference,
    async (): Promise<ArtifactShareEmailPreferenceState> =>
      loadArtifactShareEmailPreference(),
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsSaveArtifactShareEmailPreference,
    async (
      _event,
      preference: unknown,
    ): Promise<ArtifactShareEmailPreference> => {
      const parsed = parseArtifactShareEmailPreference(preference);
      if (!parsed) {
        throw new Error('Invalid artifact share email preference.');
      }
      return saveArtifactShareEmailPreference(parsed);
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.canopyCloudMobileActivationLoad,
    async (
      _event,
      options: MobileActivationLoadOptions = {},
    ): Promise<MobileActivationState> =>
      loadCanopyCloudMobileActivation(options),
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsLoadNativeAiCreditsAvailability,
    async (_event, value?: unknown): Promise<NativeAiCreditsAvailability> => {
      const scope = parseAiCreditsScopeRequest(value);
      const owner = scope
        ? await resolveAiCreditsScopeOwner(scope, { askOnce: true })
        : undefined;
      const availability = await loadNativeAiCreditsAvailability(owner);
      return scope?.kind === 'work' && owner
        ? { ...availability, workOwner: owner }
        : availability;
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsRefreshCanopyCloudEnforcedSettings,
    async (): Promise<CanopyCloudAccountPublicState> =>
      refreshCanopyCloudEnforcedSettings(),
  );

  registerIpcHandler(
    IPC_CHANNELS.secureStorageRecheck,
    async (_event, request: unknown): Promise<SecureStorageRecheckResult> => ({
      changed: await recheckSecretStorage(
        isRecord(request) && request.trigger === 'retry' ? 'retry' : 'shown',
      ),
    }),
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsLoadCanopyCloudApiKey,
    async (): Promise<string> => {
      const account = await loadCanopyCloudAccount();
      if (
        account?.authMode !== 'api_key' ||
        account.credentialSource !== 'manual'
      ) {
        return '';
      }
      return account.apiKey;
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsSaveCanopyCloudApiKey,
    (_event, request: { apiKey: string }) =>
      saveCanopyCloudApiKeyForWindow(request),
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsClearCanopyCloudApiKey,
    async (): Promise<CanopyCloudAccountPublicState> =>
      disconnectCanopyCloudAccount(),
  );

  registerIpcHandler(IPC_CHANNELS.settingsStartCanopyCloudOAuthLogin, () =>
    startCanopyCloudOAuthLoginForWindow(),
  );

  registerIpcHandler(IPC_CHANNELS.settingsCanopyCloudSignInMethods, () =>
    getCanopyCloudSignInMethodsInDaemon(() => {
      try {
        return getCanopyCloudBaseUrl();
      } catch {
        return null;
      }
    }, getCanopyCloudSignInMethodsForWindow),
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsCanopyCloudSignInStep,
    async (_event, request: unknown): Promise<CanopyCloudSignInResult> =>
      runCanopyCloudSignInForWindow(parseCanopyCloudSignInRequest(request)),
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsStartCanopyGuestSession,
    async (
      _event,
      consent: CanopyGuestConsent | undefined,
    ): Promise<CanopyCloudAccountPublicState> => {
      if (!guestSessionsAvailable()) {
        throw new Error('Guest sessions are not available in this build.');
      }
      if (
        consent &&
        typeof consent.acceptedAt === 'string' &&
        typeof consent.tosVersion === 'string'
      ) {
        await writePreferencesFile({
          guestConsentAcceptedAt: consent.acceptedAt,
          guestConsentTosVersion: consent.tosVersion,
        });
      }

      const existingRead = await readCanopyCloudAccountWithStatus();
      if (existingRead.status !== 'ok') {
        if (!existingRead.secureStorageFailure) throw existingRead.error;
        return toPublicCanopyCloudAccountState(
          null,
          existingRead.status,
          existingRead.secureStorageFailure,
        );
      }
      const existing = existingRead.entry;
      if (existing && existing.apiKey.trim().length > 0) {
        return toPublicCanopyCloudAccountState(existing);
      }

      const prefs = await readPreferencesFile();
      if (!prefs.guestConsentAcceptedAt) {
        throw new Error('Guest consent has not been recorded.');
      }

      try {
        const { mintGuest } = await import('../canopy-cloud/guest-auth');
        const result = await mintGuest();
        if (result.status.capabilities.includes(MEMORY_SEARCH_CAPABILITY)) {
          await reprobeAndApplyCanopyCloudEnforcedSettings();
          result.account = toPublicCanopyCloudAccountState(
            await loadCanopyCloudAccount(),
          );
        }
        refreshFeatureFlagContextAfterSettingsChange(
          `${CLOUD_DISPLAY_NAME} guest session`,
        );
        return result.account;
      } catch (error) {
        const secureStorageFailure = getSecureStorageFailure(error);
        if (secureStorageFailure) {
          const account = await loadCanopyCloudAccountPublicState();
          return { ...account, secureStorageFailure };
        }
        if (
          error instanceof CanopyCloudClientError &&
          error.code === 'network-error'
        ) {
          process.stderr.write(
            `[settings] ${CLOUD_DISPLAY_NAME} guest mint deferred (offline); will retry: ${formatErrorMessage(error)}\n`,
          );
          return toPublicCanopyCloudAccountState(
            await loadCanopyCloudAccount(),
          );
        }
        throw error;
      }
    },
  );

  registerIpcHandler(IPC_CHANNELS.settingsCancelCanopyCloudOAuthLogin, () =>
    cancelCanopyCloudOAuthLoginForWindow(),
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsDisconnectCanopyCloudAccount,
    async (): Promise<CanopyCloudAccountPublicState> =>
      disconnectCanopyCloudAccount(),
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsResetUnreadableCanopyCloudAccount,
    async (): Promise<ResetUnreadableCanopyCloudAccountResult> =>
      resetUnreadableCloudAccount(),
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsValidateCanopyCloudApiKey,
    (event, request: { apiKey?: string } | undefined) =>
      validateCanopyCloudApiKeyForWindow(request ?? {}, {
        dispatcher: () => runtime.dispatcher,
        caller: () => runtime.resolveCaller(event),
      }),
  );

  const issueTrackerSearch: IssueTrackerSearchRoute = {
    isOffered: isIssueTrackerOffered,
    branchPrefix: buildBranchPrefix,
    reportBranchPrefixFailure: (error) =>
      logMainProcessWarn(
        'Issue search could not read the branch-name prefix; suggested branches use none.',
        error,
      ),
  };

  registerIpcHandler(
    IPC_CHANNELS.settingsSearchLinearIssues,
    async (_event, query: unknown): Promise<LinearTicketSearchResult[]> => {
      const parsedQuery = parseLinearIssueSearchQuery(query);
      if (parsedQuery === null) return [];
      return searchLinearIssuesThroughIssueTrackers(
        parsedQuery,
        issueTrackerSearch,
      );
    },
  );

  registerIpcHandler(
    IPC_CHANNELS.issueTrackerSearchIssues,
    async (_event, request: unknown): Promise<IssueTrackerSearchResponse> =>
      searchIssueTrackerIssuesInDaemon(request, issueTrackerSearch),
  );
}

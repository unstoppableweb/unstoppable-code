import { logMainProcessError } from '../lib/main-process-logging';
import { setModelGatewayEgressOrigins } from '../local-only/gateway-egress-origin';
import { guestSessionsAvailable } from '../local-only/hosted-features';
import { saveGitHubPat } from '../lib/github-pat-save';
import {
  captureGitHubPatSave,
  captureLinearTokenSave,
  projectCredentialSaveOutcome,
} from '../lib/credential-save-outcome';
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
import { probeModelGateway } from '../services/model-gateway-probe';
import {
  observeProviderConnection,
  recordProviderConnectionFailure,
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
import { invalidatePullRequestListingCache } from '../lib/github-pr-listing';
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
import { searchLinearIssuesInDaemon } from '../canopy-runtime/daemon-linear-issue-search-route';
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
  REQUIRED_CANOPY_CLOUD_CAPABILITIES,
  type CoreIntegrationCredentialValidateResult,
} from '@canopy/protocol/canopy-core';
import { getFeatureFlagService } from '../feature-flags';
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
  authorizeModelGatewayCredential,
  clearModelGatewayCredential,
  clearModelGatewayCredentialsForEndpoint,
  clearModelGatewayCredentialsForRemovedGateway,
  defaultModelGatewayId,
  GatewayCredentialAccountChangedError,
  GatewayCredentialAuthorizationUnavailableError,
  GatewayCredentialStorageUnavailableError,
  hasModelGatewayCredential,
  isModelGatewayCredentialStorageAvailable,
  loadModelGatewayCredential,
  saveModelGatewayCredential,
} from '../lib/model-gateway-credential-store';
import {
  legacyModelGatewayCredentialSave,
  runModelGatewayCredentialSave,
  type ModelGatewayCredentialSaveProgress,
  type ModelGatewayCredentialSaveRun,
  type ModelGatewayCredentialSaveSettlement,
} from '../lib/model-gateway-credential-save-outcome';
import {
  currentModelGatewayKind,
  getCurrentModelGatewayIndex,
  refreshPersonalGatewayKey,
} from '../lib/model-gateway-state';
import { isModelGatewayUsedOnThisComputer } from '../lib/model-gateway-device-use';
import { MODEL_GATEWAY_OWNED_CUSTODY } from '../lib/model-gateway-owned-custody';
import { LOCAL_MODEL_GATEWAY_ACCOUNT_ID } from '../lib/local-model-gateway-store';
import {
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
  /** Definitive rejection by the authenticated account endpoint only. */
  credentialRejected?: boolean;
  /** @deprecated Read `memorySearchOrganizationExternalIds` (CAN-3457). */
  memorySearchOrganizationExternalId?: string;
  /** Normalized eligible memory orgs; absent when none. */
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
  invalidatePullRequestListingCache();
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
  signal?: AbortSignal,
): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort();
  }, CANOPY_CLOUD_REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      ...init,
      signal: signal
        ? AbortSignal.any([controller.signal, signal])
        : controller.signal,
    });
    // Fetch resolves at headers. Keep the deadline active through the body,
    // otherwise a stalled account response can hold a settings write forever.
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
    } catch {
      // Fall through to text body.
    }
  }

  const text = await response.text().catch(() => '');
  if (text.trim().length > 0) {
    return text.trim();
  }

  return `${response.status} ${response.statusText}`.trim();
}

/**
 * The probe returns failures as a status, so nothing rejects into the IPC
 * reporter. Only a static source and an HTTP status leave: never the response
 * body, error text or key. A rejected credential (401/403) is not a failure.
 */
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
      : // A bare "fetch failed" is the user being offline, not a defect.
        classifyFetchFailure(error, error),
    { source },
  );
}

/** One Cloud probe: the legacy status and what it says about the key. */
interface CanopyCloudProbe {
  status: DesktopCanopyServerStatus;
  outcome: CredentialProbeOutcome;
}

const unreachableCloudVerdict: CredentialProbeOutcome = {
  kind: 'verdict',
  verdict: { valid: false, errorKind: 'unreachable' },
};

async function probeCanopyCloud(
  apiKey: string,
): Promise<DesktopCanopyServerStatus> {
  return (await probeCanopyCloudWithOutcome(apiKey)).status;
}

/** `signal` is the dispatcher call's; the legacy channel's aborts only at shutdown. */
async function probeCanopyCloudWithOutcome(
  apiKey: string,
  signal?: AbortSignal,
): Promise<CanopyCloudProbe> {
  let baseUrl: string;
  try {
    baseUrl = getCanopyCloudBaseUrl();
  } catch (error) {
    return {
      status: {
        authenticated: false,
        capabilities: [],
        missingCapabilities: [...REQUIRED_CANOPY_CLOUD_CAPABILITIES],
        account: null,
        organizations: [],
        teams: [],
        error: error instanceof Error ? error.message : String(error),
      },
      outcome: { kind: 'not-configured', cause: error },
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
      signal,
    );
    if (!wellKnownResponse.ok) {
      reportCanopyCloudProbeRefusal('well-known', wellKnownResponse.status);
      return {
        status: {
          authenticated: false,
          capabilities: [],
          missingCapabilities: [...REQUIRED_CANOPY_CLOUD_CAPABILITIES],
          account: null,
          organizations: [],
          teams: [],
          error: await readErrorResponse(wellKnownResponse),
        },
        outcome: unreachableCloudVerdict,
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
    // A caller's cancellation is not a Cloud failure.
    if (signal?.aborted) throw error;
    reportCanopyCloudProbeThrown('well-known', error);
    return {
      status: {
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
      },
      outcome: unreachableCloudVerdict,
    };
  }

  const missingCapabilities = REQUIRED_CANOPY_CLOUD_CAPABILITIES.filter(
    (capability) => !capabilities.includes(capability),
  );

  if (!apiKey) {
    return {
      status: {
        authenticated: false,
        capabilities,
        missingCapabilities,
        account: null,
        organizations: [],
        teams: [],
        error: `${CLOUD_DISPLAY_NAME} API key is required.`,
      },
      outcome: {
        kind: 'verdict',
        verdict: { valid: false, errorKind: 'invalid' },
      },
    };
  }

  // The key leaves only for a caller still waiting.
  signal?.throwIfAborted();
  try {
    const accountResponse = await fetchCanopyCloud(
      buildAccountUrl(baseUrl),
      {
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
      },
      signal,
    );

    if (!accountResponse.ok) {
      reportCanopyCloudProbeRefusal('account', accountResponse.status);
      return {
        status: {
          ...(accountResponse.status === 401
            ? { credentialRejected: true }
            : {}),
          authenticated: false,
          capabilities,
          missingCapabilities,
          account: null,
          organizations: [],
          teams: [],
          error: await readErrorResponse(accountResponse),
        },
        // Only 401 marks a stored session rejected, but a 403 also refuses this key.
        outcome:
          accountResponse.status === 401 || accountResponse.status === 403
            ? {
                kind: 'verdict',
                verdict: { valid: false, errorKind: 'unauthorized' },
              }
            : unreachableCloudVerdict,
      };
    }

    const payload =
      await readJsonResponse<Partial<CanopyAccountResponse>>(accountResponse);
    // Shared protocol normalizer, so other hosts parse the same way (CAN-6997).
    const snapshot = parseCanopyAccountSnapshot(payload, capabilities);
    const effectiveMissingCapabilities =
      REQUIRED_CANOPY_CLOUD_CAPABILITIES.filter(
        (capability) => !snapshot.capabilities.includes(capability),
      );
    return {
      status: {
        ...snapshot,
        authenticated: true,
        missingCapabilities: effectiveMissingCapabilities,
        account: payload.account ?? null,
        error:
          effectiveMissingCapabilities.length > 0
            ? `${CLOUD_DISPLAY_NAME} is missing required capabilities: ${effectiveMissingCapabilities.join(', ')}`
            : null,
      },
      outcome: {
        kind: 'verdict',
        verdict:
          effectiveMissingCapabilities.length > 0
            ? {
                valid: true,
                missingCapabilities: [...effectiveMissingCapabilities],
              }
            : { valid: true },
      },
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    reportCanopyCloudProbeThrown('account', error);
    return {
      status: {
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
      },
      outcome: unreachableCloudVerdict,
    };
  }
}

/** What a Cloud key check needs before core-daemon probes the key. */
export type CanopyCloudKeyForDaemonProbe =
  | {
      readonly kind: 'key';
      readonly apiKey: string;
      /** Main's configured Cloud, which the daemon's must match. */
      readonly expected: string;
    }
  | {
      readonly kind: 'answer';
      readonly legacy: CanopyServerStatus;
      readonly outcome: CredentialProbeOutcome;
    };

/**
 * The Cloud kind of `core.integration.credential.validate`, as the desktop
 * host's port (CAN-9905): `secret`, or without it the key the app's account
 * store holds. Main never probes it; core-daemon does. Main answers only what
 * needs no request: a secure-storage failure on the stored read (a failed
 * status and a typed outcome), no key, or no Cloud configured. Any other read
 * error is rethrown.
 */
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

/**
 * The status a Cloud key check answers when core-daemon cannot probe the key
 * (CAN-9905). Main never probes in its place.
 */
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
  // Only a key over the operation's cap stays here; no key that long is
  // valid, so it is refused without a request.
  return validateCanopyCloudApiKeyThroughCore(
    route,
    requestApiKey || undefined,
    () =>
      Promise.resolve(
        failedCanopyCloudStatus(`${CLOUD_DISPLAY_NAME} API key is too long.`),
      ),
  );
}

/**
 * Why an account refresh did or did not apply a fresh server snapshot.
 * `billingStatesRefreshed` keeps the narrower boolean the telemetry sync reads.
 */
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

/**
 * Re-probe the signed-in account to refresh `organizations` + `enforcedSettings`,
 * persist the refreshed snapshot, then apply enforcement. On probe failure
 * (offline) we keep the last-known cached snapshot and still apply from it, so
 * offline pref edits get re-enforced. No-op when signed out.
 *
 * Used by startup, the periodic interval and settings membership writes.
 * Concurrent calls share at most one waiting probe per credential; that probe
 * starts after the active save so a newer snapshot cannot lose its save fence.
 */
export async function reprobeAndApplyCanopyCloudEnforcedSettings(): Promise<boolean> {
  const result = await refreshCanopyCloudAccountWithOutcome();
  return result.billingStatesRefreshed;
}

/**
 * Same refresh and dedupe as {@link reprobeAndApplyCanopyCloudEnforcedSettings},
 * reporting whether the fresh snapshot was applied and, if not, why.
 */
export async function refreshCanopyCloudAccountWithOutcome(): Promise<CanopyCloudAccountRefreshResult> {
  // Capture before any read/wait: clear + same-key replacement invalidates it.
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

/** Delays for the detached retries after a settings write's refresh misses. */
const SETTINGS_WRITE_REFRESH_RETRY_DELAYS_MS = [1_000, 5_000, 15_000];

/**
 * Counts applied refreshes so a retry can tell a later refresh already won.
 * Process-wide on purpose: after an account switch, the old account's retries
 * have nothing left to apply.
 */
let accountRefreshAppliedGeneration = 0;
let settingsWriteRefreshRetriesStopped = false;
const settingsWriteRefreshRetryTimers = new Set<
  ReturnType<typeof setTimeout>
>();

function isRetryableAccountRefreshOutcome(
  outcome: CanopyCloudAccountRefreshResult['outcome'],
): boolean {
  // Unauthenticated, stale-probe and no-key need a sign-in or a newer probe;
  // retrying them would only repeat the same request.
  return outcome === 'superseded' || outcome === 'offline';
}

/**
 * Refresh the account after a hosted settings write, so the write's effect
 * (for example a new AI gateway) reaches enforcement without waiting for the
 * periodic re-probe. The first attempt is awaited; a superseded or offline
 * miss schedules detached retries that never block the write's response.
 */
export async function refreshAccountAfterSettingsWrite(
  operationName: string,
): Promise<void> {
  const result = await refreshCanopyCloudAccountWithOutcome();
  // Read after the attempt: a refresh already in flight when the write
  // finished may apply a pre-write snapshot, and must not cancel the retries.
  // Refreshes are serialized, so any later apply started after this attempt.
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

/** Cancel pending post-write refresh retries; called when the app quits. */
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
  // Use the latest cached policies, and never reapply the previous account's
  // policies after a disconnect or credential/identity replacement.
  await applyEnforcedSettings(toPublicCanopyCloudAccountState(current));
}

async function reprobeAndApplyAccountSnapshot(
  expected: CanopyCloudAccountEntry,
  sessionProbe: CanopyCloudSessionProbe,
): Promise<CanopyCloudAccountRefreshResult> {
  // A waiting refresh reads the active refresh's saved version, while keeping
  // the caller's identity/credential fence across the wait.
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
    // Offline / probe failure: apply from the cached snapshot, unchanged.
    await applyCachedAccountEnforcementIfCurrent(entry);
    return accountRefreshResult(
      status.credentialRejected ? 'unauthenticated' : 'offline',
    );
  }

  // Memory-org eligibility is replaced, never merged: `...entry` would
  // otherwise keep a cached org the server stopped advertising (CAN-3457), and
  // org memory would keep searching an org the user may no longer search.
  const entryWithoutReplacedFields: CanopyCloudAccountEntry = { ...entry };
  for (const field of CANOPY_ACCOUNT_REFRESH_REPLACED_FIELDS)
    delete entryWithoutReplacedFields[field];
  const nextAccount: CanopyCloudAccountEntry = {
    ...entryWithoutReplacedFields,
    // Shared protocol refresh rules (CAN-6997).
    ...canopyAccountRefreshFields(status),
    account: status.account,
    updatedAt: new Date().toISOString(),
  };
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
  // The store committed pending losses with this snapshot, before the only old
  // membership diff disappeared. Authoritative refreshes (including startup)
  // also retry those receipts. Manual API-key replacement never enters here.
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
  // Reports whether PER-ORG BILLING STATE was genuinely refreshed from the
  // server, which is narrower than "the probe ran". A caller that deletes data
  // on a lapse verdict (see `TelemetrySyncService`) must be able to tell a
  // confirmed verdict from a stale one, and every early return above leaves
  // `orgBillingStates` untouched: no key, an offline probe, and an
  // unauthenticated response.
  //
  // Deliberately NOT the same question as what was persisted above. The clear
  // keeps the GATE fail-open (an omitted field must not gate anyone); this
  // boolean keeps DELETION fail-safe (an omitted field must not authorize an
  // irreversible drop). Both directions are needed, and they disagree on this
  // exact input, so the write and the report are decided separately.
  return accountRefreshResult('applied', status.orgBillingStates !== undefined);
}

/**
 * Re-probe + apply enforcement on demand (e.g. when a settings surface that
 * shows enforcement opens), then return the refreshed public account state.
 * Reuses {@link reprobeAndApplyCanopyCloudEnforcedSettings}, so it persists the
 * latest snapshot and broadcasts `preferencesChanged` when enforcement changed.
 */
export async function refreshCanopyCloudEnforcedSettings(): Promise<CanopyCloudAccountPublicState> {
  const refresh = await refreshCanopyCloudAccountWithOutcome();
  // Status-preserving: this is a pure *read* path exposed over IPC, so it must
  // not claim `read: 'ok'` for a degraded secure-store read. Post-write paths
  // (sign-in, disconnect, guest mint) legitimately keep the `'ok'` default
  // because they already know the entry they just persisted.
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

/**
 * CAN-5727: the connected account's AI Credits balance as `owner`'s runs see
 * it, read on its own: a failed subscription read never hides it. Null when
 * no account is connected or the balance read fails. Never throws.
 */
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

/**
 * Load the connected account's UD AI Credits subscription + balance from the
 * cloud. Never throws: a disconnected account yields a disconnected state, a
 * missing UD account sets `noUdAccount`, and a transient failure sets `error`.
 * (CAN-771)
 */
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

/**
 * Read the connected cloud account's entitlements via `GET /api/v1/entitlements`
 * (CAN-1037 / T21): a plain projection of the `data_sync_control` capability
 * (it no longer gates sharing) and the subscription display projection (plan /
 * trial / manageable org) that drives the sidebar subscription pill. Reading
 * entitlements never rewrites sharing preferences. Never throws: a
 * transient failure resolves with `resolved: false` (caller keeps
 * last-known-good), and an unlinked account (404) resolves with `resolved: true`
 * and no grant (`canDisableSharing: false`, `source: 'none'`, null fields).
 */
export async function loadCanopyCloudEntitlements(
  scope?: AiCreditsScopeRequest,
): Promise<CanopyCloudEntitlementsState> {
  // Personal model-library access rides on the same response (CAN-4028). It is
  // resolved against the account saved for the whole request, and survives a
  // transient failure as the last valid answer for that same account — so it
  // is reported on the unresolved branch too.
  const {
    probe,
    modelLibrary,
    accountKey: modelLibraryAccountKey,
    workModelLibrary,
    ownerKey: modelLibraryOwnerKey,
  } = await probeEntitlementsWithModelLibrary(
    scope ? await resolveAiCreditsScopeOwner(scope) : undefined,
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

/** Read the connected account's live, revocable mobile activation signal. */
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

/** No-coverage `OrgAiCreditsSpendable` used when the org read fails or 404s. */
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

/**
 * Read one org's spendable AI-credit headroom from the cloud
 * (`/api/v1/{apiNamespace}/organizations/{orgId}/billing/credits/spendable`).
 * Never throws: a 404 (native billing disabled / non-member) or any transient
 * failure degrades to no coverage so the usage-exhausted CTA still resolves.
 * (CAN-1235)
 */
export async function loadOrgAiCreditsSpendable(
  orgExternalId: string,
): Promise<OrgAiCreditsSpendable> {
  // Per-org billing gate (CAN-2311): an org that has lost the `teams`
  // capability no longer funds its members, so it reports no coverage rather
  // than a balance the gateway would refuse to spend. This is the single
  // chokepoint for the org credit pool — `loadNativeAiCreditsAvailability`
  // (and, through it, `getAiCreditsRoutingContext` in
  // `agents/ai-credits-routing.ts`) both compose their org signals from this
  // call, so gating here keeps the decision keyed to ONE org id and leaves a
  // member's other, healthy orgs spending normally.
  //
  // The SERVER is the authority here, and it is asked unconditionally. The
  // local `orgBillingStates` snapshot is deliberately NOT consulted first:
  // it refreshes on a ~20-minute background interval, so short-circuiting on
  // it would keep reporting "no coverage" to a customer who has already
  // restored billing for up to that long — spending their own money and being
  // told they cannot. The spendable endpoint refuses a genuinely lapsed org on
  // its own, so asking costs one request and removes the staleness window
  // entirely. The cached verdict still drives the lapse UI (banners, share
  // targeting); it is advisory state, not routing state.
  return (await probeOrgAiCreditsSpendable(orgExternalId)).spendable;
}

/**
 * Resolution-aware core of {@link loadOrgAiCreditsSpendable}.
 *
 * The all-false payload this returns on failure is INDISTINGUISHABLE from a
 * genuine "this org funds nothing" answer, and that ambiguity is not harmless:
 * `resolveAiCreditsCoverage` suppresses the purchase CTA only when the
 * consolidated availability is marked `inconclusive`, so a transient failure
 * here would otherwise classify a healthy org member as self-serve and invite
 * them to buy personal credits they do not need. `resolved` is what lets the
 * composition above tell those two cases apart; the exported wrapper keeps its
 * simpler never-throws shape for callers that only need coverage.
 */
async function probeOrgAiCreditsSpendable(
  orgExternalId: string,
): Promise<{ spendable: OrgAiCreditsSpendable; resolved: boolean }> {
  try {
    const spendable = await requestCanopyCloudJson<OrgAiCreditsSpendable>(
      `/api/v1/${BRAND.web.apiNamespace}/organizations/${orgExternalId}/billing/credits/spendable`,
    );
    return { spendable, resolved: true };
  } catch (error) {
    // A 404 is an ANSWER, not a failure. The endpoint returns it when native
    // billing is disabled for the org or the caller is not a member, which is
    // exactly "this org funds nothing" — the same reading the UD-account
    // composition above already gives a 404. Marking it unresolved makes the
    // whole availability payload `inconclusive`, which suppresses the purchase
    // CTA and shows "we couldn't check your account" — a state the user can
    // never clear, because every retry returns 404 again.
    if (error instanceof CanopyCloudClientError && error.status === 404) {
      return { spendable: noOrgSpendableCoverage(), resolved: true };
    }
    // Offline or the request failed. Report no coverage rather than throwing —
    // this is the "never throws" contract the callers below rely on — but say
    // so, since "we could not ask" must not read as "the org has nothing".
    return { spendable: noOrgSpendableCoverage(), resolved: false };
  }
}

/**
 * Consolidated native-billing availability signal for the usage-exhausted CTA
 * and the model picker (CAN-1235). Composes the source-agnostic personal balance
 * eligibility (native Canopy ledger OR already-linked UD mirror; the
 * `noUdAccount` blocker is intentionally ignored — we never promote UD linking)
 * with per-org spendable headroom for each of the signed-in account's orgs.
 * Never throws: a disconnected account or transient failure yields an all-false,
 * uncovered payload so the renderer always has a usable answer.
 */
export async function loadNativeAiCreditsAvailability(
  owner?: WorkOwner,
): Promise<NativeAiCreditsAvailability> {
  // `pricingUrl` keeps its name on this tunneled DTO for remote peers, but
  // names the AI Credits page: there is no pricing page.
  let pricingUrl: string;
  try {
    pricingUrl = `${getCanopyCloudBaseUrl()}/account/billing`;
  } catch (error) {
    if (!isCloudOffInLocalOnlyBuild(error)) throw error;
    // A local-only build has no AI Credits: nothing can pay, conclusively.
    return {
      personalEligible: false,
      inOrg: false,
      orgCreditPoolCovered: false,
      orgSpendable: false,
      pricingUrl: '',
    };
  }
  // `inconclusive` marks the payload as defaults rather than observations. A
  // signed-out account is a real answer (nothing can pay), so only the failure
  // paths set it.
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

  // Honor the "never throws" contract for the whole body: a disconnected
  // account, a decrypt/store failure, or a transient cloud error all degrade to
  // the all-false uncovered payload so the renderer always has a usable answer.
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
    // An org probe that never resolved contributes an all-false payload that is
    // shaped exactly like real absence of coverage. Marking the consolidated
    // read inconclusive keeps the renderer from turning "we could not ask your
    // org" into "your org has nothing, go buy your own credits".
    const orgReadsResolved = orgProbes.every((probe) => probe.resolved);
    // The personal ledger needs the SAME treatment for the same reason:
    // `loadCanopyCloudAiCredits` reports a transient subscription/balance
    // failure as `balance: null` plus a non-null `error`, which would otherwise
    // collapse to `personalEligible: false` with no marker — so a funded user
    // with no orgs gets a purchase CTA on a read that simply failed. Keyed on
    // `error`, NOT `noUdAccount`: a 404 "no UD account" is a real, conclusive
    // answer and must stay conclusive.
    const personalReadResolved = credits.error === null;
    const personalEligible = credits.balance?.eligible ?? false;
    const orgSpendable = orgSpendables.some(
      (spendable) => spendable.hasSpendableHeadroom,
    );
    /**
     * Only an unresolved read that could still CHANGE the answer is worth
     * degrading the whole payload for.
     *
     * `inconclusive` is checked before `personalEligible`/`orgSpendable` in
     * `resolveAiCreditsCoverage`, so marking it unconditionally would suppress
     * `canSpendCredits` for someone we have already positively confirmed can
     * pay — costing a paying user the "switch and resume on AI Credits" offer
     * during an unrelated org outage. Once coverage is established, a failed
     * probe elsewhere cannot un-establish it.
     */
    const definitelyCovered = personalEligible || orgSpendable;
    const readsInconclusive =
      !definitelyCovered && !(orgReadsResolved && personalReadResolved);

    return {
      // Source-agnostic: `eligible` is reported against whichever ledger is
      // active (native OR already-linked UD). Ignore `noUdAccount` — the CTA no
      // longer surfaces UD linking as a path.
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
      // The pool balance, only from a read that actually reached the pool: a
      // 404 resolves to an all-zero payload that is not a real balance. Member
      // responses omit the balance without changing spendability classification.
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
    // Invalid renderer input is intentionally wallet-only: never let it reach
    // the owner resolver, whose identifiers select persisted workspace state.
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

/**
 * This computer's saved relay device ID, or null when it has none. A failed
 * read logs only the error's name: the identity file holds key material.
 */
async function readSavedRelayDeviceId(reason: string): Promise<string | null> {
  // Dynamic: keeps the Remote Control stack out of this module's graph,
  // which App Advisor and other main modules load; index.ts bundles it.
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

/**
 * Has the relay close this computer's open connections and refuse its
 * earlier tokens (CAN-7468), for a key that sign-out doesn't revoke.
 */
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

// Guest preparation precedes the loopback listener, so its cancellation must
// be registered before the first await in the IPC handler as well.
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
    // A shared guest mint must finish for its other callers. Abandon only this
    // login's wait, and consume late completion without continuing sign-in.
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

/**
 * After disconnecting a real Canopy Cloud account, fall back to an anonymous
 * guest session so the app is never left credential-less. A fully-signed-out
 * state dead-ends contextual features (AI Credits / UD linking) with no
 * actionable control, so "signed out" should mean "anonymous guest", not
 * "no identity at all".
 *
 * Only mints when the user has already accepted the terms: an explicit guest
 * consent, or the first-run legal consent (same ToS), which is recorded as
 * guest consent so the guest record is explicit and future guest mints are
 * satisfied. A local-only build has no guest sessions, so it returns `null`
 * before recording anything. Best-effort: any failure (no recorded consent or
 * an offline mint) returns `null` and leaves the disconnected state intact.
 */
async function restoreGuestSessionAfterDisconnect(): Promise<CanopyCloudAccountPublicState | null> {
  if (!guestSessionsAvailable()) return null;
  // E2E only: the suite keeps guest mode off unless a spec opts in, as the
  // renderer does (preload's `e2eGuestModeOff`). Folded away in production.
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
      // No explicit guest consent, but the first-run legal consent covers the
      // same terms — treat it as the guest-consent basis.
      if (!prefs.legalConsentAcceptedAt) {
        return null;
      }
      // Record it as guest consent so future guest mints are satisfied.
      // Best-effort: a bookkeeping write failure must not block restoring the
      // guest session (the mint below does not itself depend on it).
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
  // Guest credentials are device-scoped and cannot be re-minted in the same
  // state once destroyed, so a disconnect must never delete one. Return the
  // existing guest state unchanged (no-op) instead of clearing + re-minting.
  // Guard on either guest signal (shared `isGuestAccount`): a guest is minted
  // with both `credentialSource: 'guest'` and `authMode: 'guest'`, but
  // legacy/normalized entries can carry `authMode: 'guest'` without
  // `credentialSource: 'guest'`, and failing open here would irreversibly
  // destroy the guest token.
  // The guard and local deletion are one account-store operation. Guest minting
  // uses the same lock, so a guest committed while disconnect is queued cannot
  // be deleted after this check.
  // The relay identity read and the local teardown run under the account lock,
  // so a sign-in's save waits and its policies always apply after them. The
  // revocations below use only the cleared account's key, which the teardown
  // doesn't touch. Safe under the lock: appliers only read the account and
  // never take the account lock.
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
  // An OAuth key and this computer's relay device are revoked in one request,
  // so the key can't mint a relay token after the cutoff (CAN-7468). Other
  // keys survive sign-out, so the device is revoked on its own. Relay token
  // mints wait for it, so a sign-in meanwhile isn't cut off; tracked after
  // the account lock is released. With no account, nothing is revoked.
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
  // A sign-in completed meanwhile: report that account, not a signed-out one.
  const replacement = await loadCanopyCloudAccount();
  if (replacement !== null) return toPublicCanopyCloudAccountState(replacement);

  // In guest-mode builds, drop back to an anonymous guest session rather than
  // leaving the app credential-less (which would dead-end AI Credits / UD
  // linking with no actionable control). Falls through to signed-out when a
  // guest cannot be minted.
  const guestState = await restoreGuestSessionAfterDisconnect();
  if (guestState) {
    return guestState;
  }

  return toPublicCanopyCloudAccountState(null);
}

async function applyLocalCloudIdentityTeardown(reason: string): Promise<void> {
  // Self-host egress: sign-out blocks the account's gateway origins even when
  // the gateway applier below throws before it records the signed-out
  // account (for example, an unreadable device gateway).
  setModelGatewayEgressOrigins([]);
  invalidateMobileActivationCache();
  refreshFeatureFlagContextAfterSettingsChange(reason);
  await applyEnforcedSettings(toPublicCanopyCloudAccountState(null));
}

async function resetUnreadableCloudAccount(): Promise<ResetUnreadableCanopyCloudAccountResult> {
  const result = await resetUnreadableCanopyCloudAccount();
  // A prior recovery attempt may have renamed the credential successfully and
  // then failed during local teardown. Its retry observes an absent file and
  // returns `not-needed`; repeat the idempotent teardown for that conclusive
  // signed-out state so enforced policy cannot remain stranded indefinitely.
  // A readable replacement account must never be torn down.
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

/**
 * A save returns its failure as a result, so report it here. A secure-storage
 * failure reports its closed record; anything else reports only the error's
 * stack frames, never its message, which can carry a path or the credential.
 */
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

async function loadGitHubPat(): Promise<string | CredentialReadFailure> {
  return credentialReadResult(await readStoredPatWithStatus());
}

// Bumped after every Linear key write, from any window or a Remote Control
// client, so each renderer can tell its cached verdict is for an older key.
let linearCredentialRevision = 0;

/** CAN-10582: presence only; the renderer never receives the Linear key. */
async function loadLinearCredentialPresence(): Promise<
  LinearCredentialPresence | CredentialReadFailure
> {
  // Sampled before the read: a write that lands during it leaves a newer
  // revision, so this answer never passes for the key that write saved.
  const revision = linearCredentialRevision;
  const state = await readLinearCredentialPresenceOnDaemon();
  return state === 'unreadable'
    ? { success: false, error: "Couldn't read saved credentials." }
    : { success: true, stored: state === 'stored', revision };
}

/**
 * `rejected` is narrower than `!valid` on purpose, and the difference is
 * load-bearing.
 *
 * `resolveOrgGatewayCredential` REFUSES to route any turn while the stored
 * record carries a `lastError`, so only a verdict the GATEWAY itself returned
 * about the key (401/403) may be persisted there. A flaky network, a timeout,
 * or a gateway that simply does not serve `/v1/models` would otherwise write a
 * durable block and leave the member stuck behind "Add a current organization
 * gateway key" with a key that is perfectly good. Those still surface inline in
 * Settings through `error`; they just do not outlive the save.
 */
interface ModelGatewayCredentialProbe extends ModelGatewayCredentialValidation {
  rejected: boolean;
  /** The same probe as the typed verdict, so callers never read `error` text. */
  verdict: CoreIntegrationCredentialValidateResult;
}

async function probeModelGatewayCredential(
  input: ModelGatewayCredentialInput,
  signal?: AbortSignal,
): Promise<ModelGatewayCredentialProbe> {
  await authorizeModelGatewayCredential(
    input.organizationId,
    input.baseUrl,
    input.gatewayId,
  );
  // The key leaves only for a caller still waiting.
  signal?.throwIfAborted();
  const kind =
    input.kind ??
    currentModelGatewayKind(
      input.organizationId,
      input.baseUrl,
      input.gatewayId,
    );
  const result = await probeModelGateway({
    baseUrl: input.baseUrl,
    apiKey: input.apiKey,
    ...(kind ? { kind } : {}),
    signal,
  });
  return {
    valid: result.status === 'connected',
    rejected: result.status === 'unauthorized',
    error:
      result.status === 'connected'
        ? null
        : result.status === 'invalid_url'
          ? 'The gateway URL is invalid.'
          : result.status === 'key_required'
            ? 'Enter a gateway API key.'
            : result.status === 'unauthorized'
              ? 'The gateway rejected this API key.'
              : 'Unable to reach the AI gateway.',
    verdict: gatewayVerdict(result.status),
  };
}

function gatewayVerdict(
  status: Awaited<ReturnType<typeof probeModelGateway>>['status'],
): CoreIntegrationCredentialValidateResult {
  switch (status) {
    case 'connected':
      return { valid: true };
    // The caller knows which input it sent.
    case 'invalid_url':
    case 'key_required':
      return { valid: false, errorKind: 'invalid' };
    case 'unauthorized':
    case 'unreachable':
      return { valid: false, errorKind: status };
  }
}

/**
 * The gateway kind of `core.integration.credential.validate`, as the desktop
 * host's port. A secure-storage failure and an authorization refusal are
 * typed outcomes that carry the error the legacy channel rejects with, and
 * have no legacy value; any other error is rethrown.
 */
export async function probeModelGatewayCredentialOutcome(
  input: ModelGatewayCredentialInput,
  signal?: AbortSignal,
): Promise<{
  legacy: ModelGatewayCredentialValidation | null;
  outcome: CredentialProbeOutcome;
}> {
  let probe: ModelGatewayCredentialProbe;
  try {
    probe = await probeModelGatewayCredential(input, signal);
  } catch (error) {
    // The device store also wraps a plain file-read error; that one is internal.
    if (
      error instanceof GatewayCredentialStorageUnavailableError &&
      error.secureStorageFailure
    )
      return {
        legacy: null,
        outcome: { kind: 'storage-unavailable', cause: error },
      };
    if (error instanceof GatewayCredentialAuthorizationUnavailableError)
      return {
        legacy: null,
        outcome: { kind: 'outside-account-policy', cause: error },
      };
    throw error;
  }
  return {
    legacy: { valid: probe.valid, error: probe.error },
    outcome: { kind: 'verdict', verdict: probe.verdict },
  };
}

const modelGatewayCredentialSaveQueues = new Map<string, Promise<void>>();
// A completed write supersedes older reads, including their final owner check.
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

/**
 * The scope a key's reads, saves and generations belong to: the account,
 * the organization and, for a gateway other than the default, the gateway
 * (CAN-10012), so one gateway's save never supersedes another's read. The
 * default's id counts as no id, so naming it or not reaches one scope.
 */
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
    // Analytics must not affect credential reads or durable saves.
    return null;
  }
}

async function observeGatewayConnection(
  organizationId: string,
  scope: string | null,
  /** `modelGatewayConnectionFingerprint`; null for no usable key. */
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

/**
 * The gateway key save, for the IPC save and both connects: its typed
 * internal outcome (`core.integration.modelGatewayCredential.save`, not
 * registered) beside the legacy value or rejection of the same run. Callers
 * serialize it per organization.
 */
export function saveModelGatewayCredentialInOrder(
  input: ModelGatewayCredentialInput,
  options: ModelGatewayCredentialSaveOptions = {},
): Promise<ModelGatewayCredentialSaveRun> {
  return runModelGatewayCredentialSave(input, options.signal, (progress) =>
    saveModelGatewayCredentialSteps(input, options, progress),
  );
}

async function saveModelGatewayCredentialSteps(
  input: ModelGatewayCredentialInput,
  options: ModelGatewayCredentialSaveOptions,
  progress: ModelGatewayCredentialSaveProgress,
): Promise<ModelGatewayCredentialSaveSettlement> {
  if (MODEL_GATEWAY_OWNED_CUSTODY)
    return saveModelGatewayCredentialInCustody(input, options);
  options.signal?.throwIfAborted();
  const { gatewayId } = input;
  const authorized = await authorizeModelGatewayCredential(
    input.organizationId,
    input.baseUrl,
    gatewayId,
  );
  if (
    options.expectedAccountId !== undefined &&
    authorized.accountId !== options.expectedAccountId
  )
    throw new GatewayCredentialAccountChangedError('Gateway account changed');
  const scope = await readGatewayConnectionScope(
    input.organizationId,
    gatewayId,
  );
  const readGeneration = gatewayCredentialSaveGeneration(scope);
  let previous: Awaited<ReturnType<typeof loadModelGatewayCredential>> = null;
  try {
    previous = await loadModelGatewayCredential(
      input.organizationId,
      undefined,
      gatewayId,
    );
    await observeGatewayConnection(
      input.organizationId,
      scope,
      modelGatewayConnectionFingerprint(
        previous?.baseUrlAtSave ?? '',
        previous && previous.validated !== false && !previous.lastError
          ? previous.apiKey
          : '',
      ),
      'read',
      previous?.validated === undefined,
      readGeneration,
      gatewayId,
    );
  } catch {
    // Analytics baseline collection must not block replacing an unreadable key.
    // The existing validation and durable writer still decide the save result.
  }
  const normalizedInput = {
    ...input,
    baseUrl: normalizeModelGatewayBaseUrl(input.baseUrl) ?? input.baseUrl,
  };
  if (!input.apiKey.trim()) {
    progress.writing = true;
    await saveModelGatewayCredential({
      organizationId: input.organizationId,
      apiKey: '',
      expectedAccountId: authorized.accountId,
      baseUrlAtSave: normalizedInput.baseUrl,
      ...(gatewayId ? { gatewayId } : {}),
    });
    progress.writing = false;
    advanceGatewayCredentialSaveGeneration(scope);
    await observeGatewayConnection(
      input.organizationId,
      scope,
      null,
      'in_app',
      false,
      undefined,
      gatewayId,
    );
    await afterModelGatewayCredentialChanged(input.organizationId, gatewayId);
    return {
      result: { organizationId: input.organizationId, action: 'cleared' },
      legacy: { valid: false, error: null },
    };
  }
  const probe = await probeModelGatewayCredential(normalizedInput);
  options.signal?.throwIfAborted();
  // A failed replacement never destroys a working key or changes its endpoint.
  if (!probe.verdict.valid)
    return {
      result: {
        organizationId: input.organizationId,
        action: 'notSaved',
        validation: probe.verdict,
      },
      legacy: { valid: false, error: probe.error },
    };
  await options.beforeSave?.();
  options.signal?.throwIfAborted();
  progress.writing = true;
  await saveModelGatewayCredential({
    organizationId: input.organizationId,
    ...(gatewayId ? { gatewayId } : {}),
    apiKey: input.apiKey,
    expectedAccountId: authorized.accountId,
    signal: options.signal,
    baseUrlAtSave: normalizedInput.baseUrl,
    lastValidatedAt: new Date().toISOString(),
    // A temporary outage cannot invalidate a prior success for the same key.
    // Rejections and credential changes still require a fresh validation.
    validated:
      probe.valid ||
      (!probe.rejected &&
        previous?.validated === true &&
        !previous.lastError &&
        previous.apiKey.trim() === input.apiKey.trim() &&
        normalizeModelGatewayBaseUrl(previous.baseUrlAtSave) ===
          normalizedInput.baseUrl),
    // Only a gateway-issued rejection becomes the durable block routing
    // reads; see `probeModelGatewayCredential`.
    lastError: probe.rejected ? (probe.error ?? undefined) : undefined,
  });
  progress.writing = false;
  advanceGatewayCredentialSaveGeneration(scope);
  if (probe.valid)
    await observeGatewayConnection(
      input.organizationId,
      scope,
      modelGatewayConnectionFingerprint(
        normalizedInput.baseUrl,
        input.apiKey.trim(),
      ),
      'in_app',
      false,
      undefined,
      gatewayId,
    );
  else
    recordProviderConnectionFailure(
      'model_gateway',
      'api_key',
      probe.rejected ? 'authentication' : 'network',
    );
  await afterModelGatewayCredentialChanged(input.organizationId, gatewayId);
  return {
    result: {
      organizationId: input.organizationId,
      action: 'saved',
      validation: { valid: true },
    },
    legacy: { valid: probe.valid, error: probe.error },
  };
}

const GATEWAY_VERDICT_TEXT = {
  invalid: 'The gateway URL is invalid.',
  unauthorized: 'The gateway rejected this API key.',
  unreachable: 'Unable to reach the AI gateway.',
} as const;

/**
 * CAN-10598 (G-2c): the save over the custody's keyed save, which authorizes,
 * probes and stores in one call (a lost reply is resent under its key). The
 * typed result and the legacy value are main's, each custody refusal is
 * main's legacy error, and the analytics read the status's fingerprint.
 */
async function saveModelGatewayCredentialInCustody(
  input: ModelGatewayCredentialInput,
  options: ModelGatewayCredentialSaveOptions,
): Promise<ModelGatewayCredentialSaveSettlement> {
  options.signal?.throwIfAborted();
  const { gatewayId } = input;
  // The device connect names the device; the custody fences the real account.
  const account =
    options.expectedAccountId === undefined ||
    options.expectedAccountId === LOCAL_MODEL_GATEWAY_ACCOUNT_ID
      ? await modelGatewayCustodyAccount(input.organizationId)
      : { expectedAccountId: options.expectedAccountId };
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
  } catch {
    // Analytics baseline collection must not block replacing an unreadable key.
  }
  const apiKey = input.apiKey.trim();
  if (apiKey) {
    await options.beforeSave?.();
    options.signal?.throwIfAborted();
  }
  // The signal cancels only until the save is sent, its session wait
  // included: the keyed save has no daemon cancel, so abandoning it would
  // report a cancel beside the key the daemon still stores. A blank key's
  // clear ignores it, as the legacy clear does.
  const result = await saveModelGatewayCredentialInDaemon(
    {
      ...account,
      organizationId: input.organizationId,
      // As sent: the custody normalizes it once, as the legacy save does.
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

/**
 * After a gateway key changed by any path (a save, a removal, or the sign-in
 * migration adopting this computer's key): republish the model registry and
 * restart that gateway's sessions so they pick up the new key.
 */
export async function afterModelGatewayCredentialChanged(
  organizationId: string,
  gatewayId?: string,
): Promise<void> {
  try {
    // A personal gateway's models show only once this computer has its key.
    if (await refreshPersonalGatewayKey()) broadcastModelRegistryUpdated();
  } catch {
    // The registry catches up on the next account refresh.
  }
  try {
    // Only that gateway's sessions: another gateway's key didn't change.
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

/**
 * CAN-10598 (G-2c): `clearModelGatewayCredential` over the custody. A
 * switched account is `unauthorized`, as the legacy clear answers it.
 */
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

/**
 * Delete this device's stored key for an organization whose gateway a hosted
 * settings write just removed, so a later connect to the same endpoint asks
 * for the key again instead of silently reusing it. Serialized with connect
 * and save for the organization; skipped when the account that authorized the
 * write is no longer the signed-in account.
 *
 * Waiting behind an in-flight connect or save, key probe included, is the
 * point: run beside it, that connect could store the removed gateway's key
 * after this clear. The wait is bounded by the probe's own 10 second timeout,
 * so at worst the removal's response, and the dialog's busy state, waits that
 * long.
 *
 * With `staleBaseUrlFingerprint`, an account sync saw the gateway leave the
 * URL with that fingerprint, from any device: only keys saved for it are
 * deleted, and connects already under way, which target another URL, are not
 * fenced.
 */
export async function clearModelGatewayCredentialForRemovedGateway(
  organizationId: string,
  expectedAccountId: string,
  staleBaseUrlFingerprint?: string,
  /**
   * The one gateway of the owner that was removed or moved (CAN-10012);
   * omitted clears every key of the organization.
   */
  gateway?: {
    gatewayId: string;
    wasDefault?: boolean;
    /** Gone from its owner's list: every key of it goes, at any URL. */
    removed?: boolean;
  },
): Promise<boolean> {
  const gatewayId = gateway?.gatewayId;
  return enqueueModelGatewayCredentialSave(organizationId, async () => {
    if (gateway?.removed) {
      const scope = await readGatewayConnectionScope(organizationId, gatewayId);
      const cleared = MODEL_GATEWAY_OWNED_CUSTODY
        ? (
            await withLegacyGatewayErrors(() =>
              clearModelGatewayCredentialInDaemon({
                scope: 'removedGateway',
                accountId: expectedAccountId,
                organizationId,
                gatewayId: gateway.gatewayId,
              }),
            )
          ).outcome === 'cleared'
        : await clearModelGatewayCredentialsForRemovedGateway({
            accountId: expectedAccountId,
            organizationId,
            gatewayId: gateway.gatewayId,
          });
      // Fence a connect for the gone gateway that started before the clear.
      if (cleared) advanceGatewayCredentialSaveGeneration(scope);
      if (!cleared) return true;
    } else if (staleBaseUrlFingerprint !== undefined) {
      const endpoint = {
        accountId: expectedAccountId,
        organizationId,
        baseUrlFingerprint: staleBaseUrlFingerprint,
        ...(gateway
          ? { gatewayId: gateway.gatewayId, wasDefault: gateway.wasDefault }
          : {}),
      };
      const cleared = MODEL_GATEWAY_OWNED_CUSTODY
        ? (
            await withLegacyGatewayErrors(() =>
              clearModelGatewayCredentialInDaemon({
                scope: 'endpoint',
                ...endpoint,
              }),
            )
          ).outcome === 'cleared'
        : await clearModelGatewayCredentialsForEndpoint(endpoint);
      if (!cleared) return true;
    } else {
      const scope = await readGatewayConnectionScope(organizationId, gatewayId);
      const result = MODEL_GATEWAY_OWNED_CUSTODY
        ? await clearModelGatewayCredentialInCustody(
            organizationId,
            expectedAccountId,
            gatewayId,
          )
        : await clearModelGatewayCredential(
            organizationId,
            expectedAccountId,
            gatewayId,
          );
      if (result === 'unauthorized') {
        logMainProcessWarn(
          '[settings] Skipped removed AI gateway key clear for an unauthorized account',
          { organizationId },
        );
        return false;
      }
      // Fence a connect that started before the removal even when no key was
      // stored; only a deleted key needs sessions and windows to re-read it.
      advanceGatewayCredentialSaveGeneration(scope);
      if (result === 'nothing-to-clear') return true;
    }
    await afterModelGatewayCredentialChanged(organizationId, gatewayId);
    broadcastModelGatewayCredentialChanged(organizationId, gatewayId);
    return true;
  });
}

/** Tell every window a gateway key changed; `gatewayId` names which one. */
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

/**
 * CAN-10598 (G-2c): with the custody on, every key change it reports also
 * reaches each window, so mounted key rows and banners re-read after a
 * write whose reply was lost. Main's own writes still broadcast as before.
 * An account key change also re-reads the Personal keys, as a save that
 * returned does, so the picker shows a gateway whose key such a write saved.
 */
export function startModelGatewayCustodyKeyChangeBroadcasts(): () => void {
  if (!MODEL_GATEWAY_OWNED_CUSTODY) return () => undefined;
  return subscribeModelGatewayCustodyKeyChanges(
    (organizationId) => {
      broadcastModelGatewayCredentialChanged(organizationId);
    },
    async () => {
      if (await refreshPersonalGatewayKey()) broadcastModelRegistryUpdated();
    },
  );
}

/** An opt-out yields to "Use only my AI gateway", which keeps routing here. */
async function isModelGatewayNotUsedOnThisComputer(
  organizationId: string,
): Promise<boolean> {
  // An unknown choice (background service down) shows as not used here, as
  // routing treats it.
  return (
    !(await isModelGatewayUsedOnThisComputer(organizationId).catch(
      () => false,
    )) &&
    !getCurrentModelGatewayIndex().byOrganization.has(
      normalizeUuid(organizationId) ?? organizationId,
    )
  );
}

/**
 * CAN-10598 (G-2c): the key row's state from the custody's status, which
 * never carries the key: its mask, and main's analytics fingerprint.
 */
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
    // As the legacy read: unavailable storage is a renderable state.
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
    // As the legacy row: a failed read still reports main's write policy.
    storageAvailable:
      secureStorageFailure === null ||
      isModelGatewayCredentialStorageAvailable(),
    ...(status?.keyForOtherUrl ? { keyForOtherUrl: true } : {}),
    ...(notUsedOnThisComputer ? { notUsedOnThisComputer: true } : {}),
    ...(secureStorageFailure ? { secureStorageFailure } : {}),
  };
}

async function saveLinearToken(token: string): Promise<void> {
  try {
    await saveLinearTokenOnDaemon(token);
  } finally {
    // An acknowledgement can be lost after the vault commit.
    linearCredentialRevision += 1;
  }
}

/** The Settings API key save, shared with App Advisor (CAN-6008). */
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

/** The Settings browser sign-in, shared with App Advisor (CAN-6008). */
export async function startCanopyCloudOAuthLoginForWindow(): Promise<{
  status: CanopyServerStatus;
  account: CanopyCloudAccountPublicState;
  guestDataMerged?: boolean;
}> {
  const result = await runCanopyCloudSignInForWindow({ method: 'browser' });
  // The legacy browser login only ever signs in or throws.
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

/**
 * The account a sign-in started from, kept while its second factor waits.
 * Guest mints resume during that wait, so the two-factor step's own snapshot
 * could name a different guest than the one whose ticket the flow carries.
 */
let twoFactorSignInPreviousAccount: CanopyCloudAccountEntry | null = null;

/**
 * One in-app account screen step (CAN-10018), wrapped in the same sign-in
 * preparation as the browser login: guest mints pause, a guest is linked with
 * a single-use ticket, and a completed sign-in rebinds the guest's local
 * Ledger scopes, revokes the replaced desktop key, and refreshes flag context.
 * Steps that cannot sign anyone in (sign-up, verification, reset requests)
 * skip the preparation entirely.
 */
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
    // A guest request may have started before this OAuth attempt. Let it
    // settle before taking the account snapshot so its identity can ride
    // the OAuth link ticket. Mints started after the barrier wait for OAuth
    // and then reuse the resulting real account.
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
    // A second factor finishes the sign-in that the first step started from.
    const previousAccount =
      request.method === 'two-factor' && twoFactorSignInPreviousAccount
        ? twoFactorSignInPreviousAccount
        : previousRead.entry;
    if (request.method !== 'two-factor') twoFactorSignInPreviousAccount = null;
    signal.throwIfAborted();
    assertCanopyCloudStorageAvailable();
    // CAN-934: when signing in while holding a guest credential, mint a
    // single-use link ticket so the token exchange re-owns the guest's data
    // onto the real user. Best-effort — a failure here fails open (sign-in
    // proceeds with no merge). A second factor finishes a sign-in whose ticket
    // was already presented, so it mints none.
    let guestLinkTicket: string | null = null;
    const guestApiKey = isGuestAccount(previousAccount)
      ? previousAccount?.apiKey
      : undefined;
    if (guestApiKey && request.method !== 'two-factor') {
      try {
        // CAN-9905: minted on core-daemon with the guest's own credential.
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
    // Transfer cancellation ownership to the login flow synchronously.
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
      // The sign-in succeeded but the guest's work stayed on the guest account.
      reportMainAppError(
        createAppError('external.service_unavailable', {
          source: 'canopy-cloud.guest-merge.not-merged',
        }),
      );
    }
    if (response.guestDataMerged === true) {
      // The server merged the guest into this account, its mirrored
      // Ledger scopes included, so the guest's local scopes follow (LD02).
      // Only this launch knows the guest's ID: record the rebind durably
      // before reporting the sign-in. It is applied in the background.
      await rebindLedgerGuestScopes(
        previousAccount?.account?.id ?? '',
        response.account.account?.id ?? '',
      );
    }
    // OAuth already persisted and applied the authoritative token snapshot.
    // A second account probe only delays the desktop after confirmation.
    // Revocation targets the captured old key and cannot alter the new one.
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

/** Methods the connected server offers the account screen (CAN-10018). */
export async function getCanopyCloudSignInMethodsForWindow(): Promise<CanopyCloudSignInMethods> {
  const { fetchCanopyCloudSignInMethods } =
    await import('../canopy-cloud/oauth-login');
  return fetchCanopyCloudSignInMethods();
}

/** Cancels the pending browser sign-in, shared with App Advisor (CAN-6008). */
export async function cancelCanopyCloudOAuthLoginForWindow(): Promise<void> {
  pendingOAuthPreparation?.abort();
  const { cancelCanopyCloudOAuthLogin } =
    await import('../canopy-cloud/oauth-login');
  cancelCanopyCloudOAuthLogin();
}

/**
 * The Settings API key check, shared with App Advisor (CAN-6008). Without a
 * route it dispatches as the desktop main process.
 */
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

  // What a connected provider carries over from the user's own setup, for
  // the confirmation under its sign-in (CAN-3701). Counted by the daemon
  // only (CAN-9909): an outage is a typed refusal, never a read in process.
  // The route loads with its daemon modules on the first read.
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
      // Admits only tracked app windows and authorized bridge senders.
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
    async (_event, token: string): Promise<CredentialSaveResult> =>
      projectCredentialSaveOutcome(
        await captureGitHubPatSave(token, {
          save: async (value) => {
            try {
              await saveGitHubPat(value);
            } catch (error) {
              // The native file may have changed before a vault refusal.
              // A failed reset must not mask the save's storage failure.
              try {
                resetGitHubCredentialState();
              } catch {
                // The original error below is what the renderer is told.
              }
              throw error;
            }
          },
          storageFailure: credentialStorageFailure,
          resetCredentialState: resetGitHubCredentialState,
          refreshFeatureFlags: () =>
            refreshFeatureFlagContextAfterSettingsChange('GitHub token save'),
        }),
        (error, failure) =>
          reportCredentialSaveFailure('github-pat', error, failure),
      ),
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
    async (_event, token: string): Promise<CredentialSaveResult> =>
      projectCredentialSaveOutcome(
        await captureLinearTokenSave(token, {
          save: saveLinearToken,
          storageFailure: credentialStorageFailure,
        }),
        (error, failure) =>
          reportCredentialSaveFailure('linear-token', error, failure),
      ),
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
      if (MODEL_GATEWAY_OWNED_CUSTODY)
        return loadModelGatewayCredentialStateInCustody(
          organizationId,
          expectedBaseUrl,
          gatewayId,
          scope,
          readGeneration,
        );
      let record: Awaited<ReturnType<typeof loadModelGatewayCredential>> = null;
      let keyForOtherUrl = false;
      let notUsedOnThisComputer = false;
      let secureStorageFailure: SecureStorageFailure | null = null;
      try {
        record = await loadModelGatewayCredential(
          organizationId,
          expectedBaseUrl,
          gatewayId,
        );
        keyForOtherUrl =
          !record?.apiKey.trim() &&
          (await hasModelGatewayCredential(organizationId, gatewayId));
        notUsedOnThisComputer =
          await isModelGatewayNotUsedOnThisComputer(organizationId);
        await observeGatewayConnection(
          organizationId,
          scope,
          modelGatewayConnectionFingerprint(
            record?.baseUrlAtSave ?? '',
            record && record.validated !== false && !record.lastError
              ? record.apiKey
              : '',
          ),
          'read',
          record?.validated === undefined,
          readGeneration,
          gatewayId,
        );
      } catch (error) {
        // Secure storage being unavailable is a renderable state, not an IPC
        // failure: the credential field must stay disabled rather than looking
        // writable and failing only after the member pastes a key. Corrupt/IO
        // errors still reject so callers do not mistake lost data for no key.
        secureStorageFailure = getSecureStorageFailure(error);
        if (
          !secureStorageFailure &&
          !(error instanceof GatewayCredentialStorageUnavailableError)
        ) {
          throw error;
        }
      }
      // CAN-10596: key status only; the key never leaves main. A blank key
      // reads as none, as routing treats it.
      const savedKey = record?.apiKey ?? '';
      const keyPrefix = /^[a-z]{2,4}-/i.exec(savedKey)?.[0] ?? '';
      // The mask always hides at least four characters: a short key drops
      // its last four, and a key barely longer than its prefix drops both.
      const hiddenLength = savedKey.length - keyPrefix.length;
      const maskedSuffix =
        hiddenLength >= 8
          ? `${keyPrefix}…${savedKey.slice(-4)}`
          : hiddenLength >= 4
            ? `${keyPrefix}…`
            : '…';
      const keyStatus: ModelGatewayKeyStatus =
        savedKey.trim() === ''
          ? { hasKey: false, apiKey: '' }
          : { hasKey: true, apiKey: 'present', maskedSuffix };
      return {
        ...keyStatus,
        organizationId,
        ...(gatewayId ? { gatewayId } : {}),
        baseUrlAtSave: record?.baseUrlAtSave ?? '',
        updatedAt: record?.updatedAt,
        lastValidatedAt: record?.lastValidatedAt,
        lastError: record?.lastError,
        storageAvailable: isModelGatewayCredentialStorageAvailable(),
        ...(keyForOtherUrl ? { keyForOtherUrl: true } : {}),
        ...(notUsedOnThisComputer ? { notUsedOnThisComputer: true } : {}),
        ...(secureStorageFailure ? { secureStorageFailure } : {}),
      };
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
      // The same id rule as a load, so a save never lands in a slot no load
      // reads.
      const gatewayId =
        rawInput.gatewayId === undefined
          ? undefined
          : (normalizeUuid(rawInput.gatewayId) ?? undefined);
      if (rawInput.gatewayId !== undefined && gatewayId === undefined)
        throw new Error('Invalid AI gateway.');
      // An allowlist: this channel also reaches a Remote Control tunnel.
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
    // Status-preserving read: a degraded secure-store read must reach the
    // renderer as `read: 'unavailable' | 'error'` rather than as a `null` entry
    // that is indistinguishable from a real sign-out. See
    // `CanopyCloudAccountPublicState.read`.
    async (): Promise<CanopyCloudAccountPublicState> =>
      loadCanopyCloudAccountPublicState(),
  );

  registerIpcHandler(
    IPC_CHANNELS.settingsGetCanopyCloudBaseUrl,
    // Main's build Cloud, verified on core-daemon (CAN-9905); null: none.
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
    // Preserve legacy strings. Every other payload must pass strict validation.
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
      const owner = scope ? await resolveAiCreditsScopeOwner(scope) : undefined;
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
        const owner = await resolveAiCreditsScopeOwner(scope);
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
        // A local-only build has no hosted model library to watch.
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
      // The type annotation is erased at runtime, so validate the
      // renderer-supplied payload here rather than letting a malformed body
      // reach an authenticated PATCH and come back as the generic "Could not
      // save digest settings." The route requires all three booleans, so this
      // keeps that invariant on the sending side.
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
      // Validate the renderer payload before an authenticated PATCH. Unlike
      // the digest save this rejects: there is no state shape to carry a
      // failure, and a substituted default would overwrite the real choice.
      const parsed = parseInstallUpdateEmailPreference(preference);
      if (!parsed) {
        throw new Error('Invalid install update email preference.');
      }
      return saveInstallUpdateEmailPreference(parsed);
    },
  );

  // A local-only build never reaches the cloud here: the cloud client reads
  // it as "not configured" before any request, so the load answers
  // unavailable and the save rejects, as the install-update handlers do.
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
      // Validate the renderer payload before an authenticated PATCH, and
      // reject: a substituted default would overwrite the real choice.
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
      const owner = scope ? await resolveAiCreditsScopeOwner(scope) : undefined;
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
      // Only an explicit Retry skips the throttle; anything else is `shown`.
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

  // Core-daemon's answer (CAN-9905) when its Cloud is main's own.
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
      // A local-only build has no guest sessions; refuse before recording
      // consent. Its first run never offers guest mode.
      if (!guestSessionsAvailable()) {
        throw new Error('Guest sessions are not available in this build.');
      }
      // Record consent locally first so a mint that must be retried later
      // (offline first launch) still has the recorded acceptance. Consent is a
      // desktop-local record; the guest-mint endpoint does not receive it.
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

      // Idempotent: if a credential is already connected, do not mint again.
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

      // Require recorded consent before minting a guest (legal), whether from
      // this call or a prior one.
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
        // Offline / transient network failure: consent is already persisted, so
        // the app can enter the shell and retry the mint later. Surface the
        // current (unconnected) account state instead of failing the gate.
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

  registerIpcHandler(
    IPC_CHANNELS.settingsSearchLinearIssues,
    async (_event, query: unknown): Promise<LinearTicketSearchResult[]> => {
      const parsedQuery = parseLinearIssueSearchQuery(query);
      if (parsedQuery === null) return [];
      return searchLinearIssuesInDaemon(parsedQuery);
    },
  );
}

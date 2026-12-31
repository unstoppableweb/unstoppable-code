import type {
  McpDefinitionConfigIdsRead,
  McpRemovalPlan,
} from '../mcp/config-repository';
import {
  InspectMcpRemovalRequestSchema,
  ForceMcpRemovalRequestSchema,
} from '@canopy/protocol/mcp-removal';
import {
  listMcpRemovalCandidatesThroughCore,
  inspectMcpRemovalThroughCore,
  forceMcpRemovalThroughCore,
  mcpHarnessInstallRecordsThroughCore,
  mcpHarnessStagingThroughCore,
} from '../canopy-runtime/mcp-removal-dispatch';
import {
  getProxyStateThroughCore,
  applyProxyPortThroughCore,
} from '../canopy-runtime/mcp-proxy-dispatch';
import { z } from 'zod';
import {
  ACCOUNT_MCP_LABEL_MAX_LENGTH,
  isAccountMcpInstanceConfigId,
  isMcpServerCommandAllowed,
  mcpServerCommandRefusal,
  parseMcpExtraHeaders,
  providerConnectorSettingsUrl,
} from '@canopy/protocol/mcp-servers';
import { normalizeInstalledAt } from '@canopy/protocol/installed-items';
import { McpSignInStateSchema } from '@canopy/protocol/remote-control';
import {
  isSameWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import {
  accountMcpConnectionsAvailable,
  mergeAccountMcpInventory,
  withAccountMcpInventory,
} from '../mcp/account-catalog';
import { findAccountMcpRow } from '@canopy/ui-app/capability/accountMcpRows';
import {
  accountMcpConnectionForRef,
  isCustomAccountMcpServerKey,
  legacyAccountMcpConnectionId,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';
import { isConclusiveAccountRead } from '@canopy/desktop-shared/lib/canopy-cloud-account-read';
import {
  loadCanopyCloudAccount,
  loadCanopyCloudAccountPublicState,
  peekCanopyCloudAccountId,
  peekCanopyCloudAccountIdentity,
  subscribeCanopyCloudAccountChanges,
} from '../lib/canopy-cloud-account-store';
import {
  awaitAccountMcpConnectionOnRoute,
  getAccountMcpConnectionOnRoute,
  listAccountMcpConnectionsOnRoute,
  listAccountMcpUpstreamToolsOnRoute,
  removeAccountMcpConnectionOnRoute,
  disconnectAccountMcpConnectionOnRoute,
  setAccountMcpConnectionToolsOnRoute,
} from '../lib/daemon-mcp-account-route';
import {
  listAccountMcpConnections,
  startAccountMcpConnection,
  getAccountMcpConnection,
  disconnectAccountMcpConnection,
  setAccountMcpConnectionTools,
  listAccountMcpUpstreamTools,
  invalidateAccountMcpConnections,
  accountMcpConnectionsChanged,
  removeAccountMcpConnection,
  updateAccountMcpConnection,
} from '../canopy-cloud/mcp-connections';
import { rewriteMcpServerRefs } from '../mcp/server-ref-rewrite';
import {
  excludeMcpScopeClaimProjects,
  readMcpScopeProjects,
  startMcpScopeAccountFills,
} from '../mcp/scope-account-fill-runner';
import { getMcpHttpAuthDefault } from '@canopy/execution-engine/lib/mcp-http-auth';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import {
  readMcpAccountIndexEntry,
  readMcpAccountIndexLookup,
} from '../mcp/account-routing';
import { spawnMcpConnectionProbe } from '../mcp/connection-process';
import {
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { mcpConfigRepository as configRepository } from '../mcp/config-store';
import {
  McpConfigRemovalService,
  McpOrdinaryRemovalError,
  removalChangedNothing,
  withNoEffects,
  type McpOrdinaryRemovalOptions,
} from '../mcp/config-removal-service';
import {
  reconcileForcedRemoval,
  runForcedRemoval,
  type ForcedRemovalHost,
} from '../mcp/forced-removal';
import {
  confirmRemovalCredentialsInDaemon,
  daemonOutageError,
  forceRemovalInDaemon,
} from '../lib/daemon-mcp-curated-route';
import {
  McpScopeFillSchema,
  MCP_SCOPE_CLAIM_EXCLUSIONS_MAX,
  type CatalogMcpServerDeletePrecondition,
  type CatalogMcpServerLeafIdentity,
  type McpOAuthLogin,
} from '@canopy/protocol/canopy-core';
import type {
  ForceMcpRemovalRequest,
  ForceMcpRemovalResult,
} from '@canopy/protocol/mcp-removal';
import {
  McpConfigNotFoundError,
  McpConfigStateError,
} from '../mcp/config-repository-format';
import {
  accountProbeReroutedRefusal,
  checkMcpServerHealthInDaemon,
  deleteMcpServerInDaemon,
  discoverAccountMcpToolsInDaemon,
  getMcpServerToolsInDaemon,
  isMcpServerDaemonProbeEligible,
  isMcpServerReadRefusal,
  isUnconfirmedMcpServerWrite,
  listDetectedMcpServersInDaemon,
  listMcpServerStatusesInDaemon,
  loadMcpServerInDaemon,
  loadMcpServerIndexInDaemon,
  removeMcpServerInDaemon,
  saveMcpServerInDaemon,
  setMcpConfigEnabledInDaemon,
  startMcpOAuthLoginInDaemon,
  testMcpServerConnectionInDaemon,
  type McpServerCallOptions,
  type McpServerProbeCallOptions,
  type McpServerReadOptions,
  type McpServerRemovalDaemon,
  type McpServerRemovalLocalStep,
} from '../lib/daemon-mcp-server-route';
import type { BrowserWindow, IpcMainInvokeEvent, WebContents } from 'electron';
import { DEFAULT_MCP_HTTP_AUTH_HANDLER } from '@canopy/desktop-shared/types';
import { MCP_SERVER_CHANNELS } from '@canopy/desktop-shared/constants/mcp-server-channels';
import type {
  AccountMcpConnectionSummary,
  SaveMcpServerRequest,
  SaveMcpServerResult,
  ClearMcpOAuthTokenRequest,
  ListDetectedMcpServersRequest,
  McpProxyState,
  McpServerData,
  McpServerFile,
  McpServerFileView,
  McpServerIndexEntry,
  McpServersIndexFile,
  McpServerConfigSummary,
  McpServerHealthCheckResult,
  McpServerTestConnectionResult,
  McpServerToolsCacheEntry,
  AccountMcpConnectionFailure,
  AccountMcpConnection,
  AccountMcpUpstreamTool,
  RemoveAccountMcpConnectionResponse,
  RewriteMcpServerRefsRequest,
  RewriteMcpServerRefsResponse,
  StartAccountMcpConnectionResponse,
  McpServerDefinitionData,
  McpServerConfigData,
  StartMcpOAuthLoginRequest,
  StartMcpOAuthLoginResponse,
  McpOAuthAttemptKey,
  VerifyMcpOAuthConnectionRequest,
  VerifyMcpOAuthConnectionResult,
  StartMcpOAuthPluginTarget,
  McpHttpAuthHandler,
  ProviderConnectorProvider,
  McpScopeProjectsRead,
} from '@canopy/execution-engine/types/mcp-servers';
import {
  AccountMcpConnectionError,
  normalizeCuratedMetadata,
  normalizeHttpAuthHandler,
} from '@canopy/execution-engine/types/mcp-servers';
import { sanitizeEnvVars } from '@canopy/execution-engine/lib/mcp-security';
import {
  projectMcpServerData,
  mergeControllerServerUrls,
  projectMcpServerFile,
  resolveAccountSecretInputs,
  resolveMcpServerInput,
} from '../mcp/server-secret-view';
import { resolveRemoteBridgeSender } from '../remote-control/host/bridge-window';
import { StoredSecretError } from '../lib/stored-secrets';
import {
  readPreferencesFile,
  syncPreferencesFromAuthority,
  updatePreferencesFile,
} from '../lib/preferences-store';
import { getMcpHttpProxyService } from '../mcp/http-proxy-service';
import { resumeChatsAfterMcpOAuthSuccess } from '../lib/auth-failure-resume';
import {
  McpOAuthRefreshUnavailable,
  setMcpOAuthSettledListener,
} from '../mcp/oauth-client';
import { getMcpOAuthCoordinator } from '../mcp/oauth-coordinator';
import {
  mcpRemoteSignInFor,
  type McpRemoteSignInTarget,
} from '../mcp/remote-sign-in';
import { McpOAuthAttempts, type McpOAuthAttempt } from '../mcp/oauth-attempts';
import { McpVerificationAttempts } from '../mcp/verification-attempts';
import {
  clearMcpOAuthToken,
  clearMcpOAuthTokensForServer,
  getMcpOAuthAuthStatusForDefinition,
  getMcpOAuthTokenRevision,
  getMcpOAuthCredentialRevision,
  setMcpOAuthTokensChangedListener,
  takeMcpOAuthToken,
  type TakenMcpOAuthToken,
} from '../mcp/oauth-token-store';
import {
  logMainProcessError,
  logMainProcessWarn,
} from '../lib/main-process-logging';
import { sendToAllWindows } from '../lib/window-send';
import { confirmSetUpHarnesses } from '../lib/confirm-set-up-harnesses';
import {
  createInventoryCollectionReader,
  listDetectedMcpServersForSelections,
  overlayDetectedStandaloneOAuthState,
  selectionNeedsMainOnlyDetectedInventory,
} from '../plugins/mcp-inventory';
import {
  buildPluginHttpMcpServerForAuth,
  type PluginHttpMcpServerForAuth,
  type PluginMcpAuthIdentity,
} from '../plugins/plugin-mcp-auth';
import {
  pluginMcpOAuthProbeInputs,
  standaloneMcpOAuthProbeInputs,
} from '../mcp/oauth-probe-inputs';
import { probeMcpHttpOAuthRequirement } from '../mcp/oauth-probe';
import { loadMarketplaces } from '../plugins/plugin-service';
import {
  readPluginMcpAuthEntries,
  resolvePluginAuthPrimaryPath,
  resolvePluginInfoPath,
} from '../plugins/plugin-resolver';
import { openExternalGuarded } from '../lib/open-external';
import { listAdvertisedProviderConnectors } from '../mcp/provider-connectors';
import { registerIpcHandler } from './register';
import { notifyDesktopInventoryChanged } from '../services/desktop-inventory-sync-signals';
import {
  IdentifierValidationError,
  validateId,
  validateMcpServerRefId,
} from '../lib/validation';
import {
  listCuratedMcpServers,
  readCachedCuratedMcpServers,
  refreshCuratedMcpServers,
} from '../mcp/curated-catalog';
import {
  getDaemonMcpCuratedEvents,
  listCuratedMcpServersInDaemon,
  refreshCuratedMcpServersInDaemon,
  resolveRemoteImageInDaemon,
} from '../lib/daemon-mcp-curated-route';
import {
  MCP_HARNESS_STAGERS,
  forgetMcpServerHarnessInstalls,
  installMcpServerForHarnesses,
  installMcpServerForHarnessesOnCore,
  mainMcpHarnessStagingFacts,
  resyncMcpServerHarnessInstalls,
  retryMcpServerHarnessInstall,
  retryMcpServerHarnessInstallOnCore,
  withMcpHarnessInstalls,
  type McpHarnessInstallAdmission,
  type McpHarnessInstallDeps,
} from '../mcp/harness-installs';
import {
  MCP_ACCEPT_HEADER,
  discoverHttpTools,
  getMcpToolsCacheEntry,
  mcpToolsSource,
  mcpToolsSourceFingerprint,
  mergeConfigIntoDefinition,
  withStoredOAuthAuthorization,
  writeMcpToolsCacheEntry,
  fetchWithSafeRedirects,
} from '../mcp/tool-discovery';
import {
  listMcpToolNames,
  McpToolDiscoveryError,
  type McpToolsPage,
} from '../mcp/tool-list';
import { MCP_MAX_RESPONSE_BYTES as MCP_DISCOVERY_MAX_RESPONSE_BYTES } from '@canopy/mcp-oauth-core';
import {
  listMcpServerStatuses,
  clearMcpServerAuthHealthCache,
  daemonMcpServerStatusNeedsLocalResolution,
  getMcpServerHealth,
  getMcpServerHealthGeneration,
  recordMcpServerHealth,
  shouldHydrateDaemonMcpServerHealth,
} from '../mcp/connection-status';
import { refreshCodexSessionsAfterMcpOAuth } from '@canopy/core-runtime/node/agent/session';
import { MCP_ACCOUNT_RECONNECT_DETAIL } from '../mcp/account-copy';
import {
  captureMcpRefRewriteOutcome,
  captureMcpServerDeleteOutcome,
  mcpRemovalIncompleteCode,
  recordMcpRefRewriteFailure,
  inMcpRefRewritePhase,
  unwrapMcpRefRewriteOutcome,
  type McpRefRewriteOutcome,
  type McpServerDeleteOutcome,
} from '../mcp/server-ref-rewrite-outcome';

const SAFE_ID_RE = /^[a-f0-9-]+$/;

const deviceOAuthTarget = z.object({
  serverId: z.string().regex(SAFE_ID_RE),
  configId: z.string().regex(SAFE_ID_RE),
  expectedAccountId: z.string().min(1).max(256).nullable(),
});
const attemptIdSchema = z.string().uuid();
const configurationRevisionSchema = z.string().regex(/^[a-f0-9]{64}$/);
const configurationRevisionKey = randomBytes(32);
function deviceConfigurationRevision(
  definition: McpServerDefinitionData,
  config: McpServerConfigData,
): string {
  return createHmac('sha256', configurationRevisionKey)
    .update(stableStringify([definition, config]))
    .digest('hex');
}
function harnessSaveReceipt(
  file: McpServerFile,
  identity: string | null,
  generation: number,
): string | undefined {
  const { definition, configs } = file.server;
  const config = configs.find((entry) => entry.enabled);
  if (definition.type !== 'http' || !config) return undefined;
  return createHmac('sha256', configurationRevisionKey)
    .update(
      stableStringify([
        'desktop-harness-save',
        identity,
        generation,
        definition,
        config,
      ]),
    )
    .digest('hex');
}
const harnessSaveOptionsSchema = z
  .object({
    harnessInstallAccountId: deviceOAuthTarget.shape.expectedAccountId,
  })
  .strict();
const deviceOAuthVerification = deviceOAuthTarget
  .extend({
    verificationId: attemptIdSchema,
    deadlineMs: z.number().int(),
    configurationRevision: configurationRevisionSchema.optional(),
  })
  .strict();
const deviceOAuthCancellation = z.union([
  z.object({ attemptId: attemptIdSchema }).strict(),
  z.object({ verificationId: attemptIdSchema }).strict(),
]);
const keyedDeviceStart = deviceOAuthTarget
  .extend({
    attemptId: attemptIdSchema,
    startDeadlineMs: z.number().int(),
    configurationRevision: configurationRevisionSchema,
    rejectedOAuthTokenRevision: z
      .union([z.literal('missing'), z.string().regex(/^[a-f0-9]{64}$/)])
      .optional(),
    browser: z.literal('external').optional(),
    force: z.literal(false).optional(),
  })
  .strict();

/** Main's own account connection list, projected to its non-secret summary. */
async function listAccountMcpConnectionSummaries(): Promise<
  AccountMcpConnectionSummary[]
> {
  const connections = await listAccountMcpConnections();
  return connections.map(
    ({
      id,
      serverKey,
      configId,
      displayName,
      status,
      kind,
      authMode,
      upstreamHost,
      hasExtraHeaders,
      label,
      isDefault,
    }): AccountMcpConnectionSummary => ({
      id,
      serverKey,
      configId,
      displayName,
      status,
      kind,
      ...(authMode === undefined ? {} : { authMode }),
      ...(upstreamHost === undefined ? {} : { upstreamHost }),
      ...(hasExtraHeaders === undefined ? {} : { hasExtraHeaders }),
      // Several accounts per connector (CAN-6226); absent on older clouds.
      ...(label ? { label } : {}),
      ...(isDefault === undefined ? {} : { isDefault }),
    }),
  );
}

/**
 * A local window's sender id, the only caller the MCP account daemon route
 * serves; a remote-bridge window (or main) runs in process (CAN-9911 S12).
 */
function accountWindowSenderId(event: IpcMainInvokeEvent): number | undefined {
  return resolveRemoteBridgeSender(event.sender) === null
    ? event.sender.id
    : undefined;
}

/** This computer's own window (CAN-9913 7.11ap): not a Remote Control bridge window, not main (no sender). */
function isLocalWindowCall(event: IpcMainInvokeEvent | undefined): boolean {
  const sender = event?.sender;
  return sender != null && resolveRemoteBridgeSender(sender) === null;
}

function assertLocalOAuthCaller(event: IpcMainInvokeEvent): void {
  if (resolveRemoteBridgeSender(event.sender) !== null)
    throw new Error('Open this sign-in on the desktop.');
}

/**
 * The paired computer behind a remote window's sign-in start (CAN-7788):
 * the page opens in its browser and its redirect comes back over the
 * session. Undefined for this computer's own windows.
 */
function remoteOAuthSignIn(
  event: IpcMainInvokeEvent,
  request: Pick<StartMcpOAuthLoginRequest, 'browser' | 'mcpSignInStartId'>,
): McpRemoteSignInTarget | undefined {
  if (resolveRemoteBridgeSender(event.sender) === null) return undefined;
  const startId = McpSignInStateSchema.safeParse(request.mcpSignInStartId);
  if (!startId.success) throw new Error('Invalid MCP sign-in start.');
  const target = mcpRemoteSignInFor(event.sender, startId.data);
  if (!target) throw new Error('The connection to the other computer closed.');
  if (request.browser === 'embedded')
    throw new Error('Open this sign-in in your browser.');
  return target;
}

// One Add for every harness (CAN-6815): records beside the index, written by
// the core (CAN-3166 S14). Main stages each harness and keeps the checks that
// need this process; the core commits the outcome.
const harnessInstallRecords = mcpHarnessInstallRecordsThroughCore;
const harnessInstallDeps: McpHarnessInstallDeps = {
  records: harnessInstallRecords,
  loadServer: (serverId) =>
    readServer(serverId).catch((): undefined => undefined),
  compatibility: async (file) => {
    const key = file.server.definition.curated?.key;
    if (key === undefined) return undefined;
    const catalog = await readCachedCuratedMcpServers().catch((): null => null);
    return catalog?.servers.find((entry) => entry.key === key)
      ?.harnessCompatibility;
  },
  stagers: MCP_HARNESS_STAGERS,
  now: () => new Date().toISOString(),
  confirmedSetUpHarnesses: confirmSetUpHarnesses,
};

const harnessInstallRequestSchema = z
  .object({
    serverId: z.string().regex(SAFE_ID_RE),
    configId: z.string().regex(SAFE_ID_RE),
    harnesses: z
      .array(z.enum(['claude', 'codex', 'cursor', 'copilot', 'opencode']))
      .max(5),
    pendingHarnesses: z
      .array(z.enum(['claude', 'codex', 'cursor', 'copilot', 'opencode']))
      .max(5)
      .optional(),
    mode: z.enum(['add', 'catch-up']).optional(),
    harnessInstallReceipt: configurationRevisionSchema.optional(),
  })
  .strict();

const harnessRetryRequestSchema = z
  .object({
    serverId: z.string().regex(SAFE_ID_RE),
    harness: z.enum(['claude', 'codex', 'cursor', 'copilot', 'opencode']),
  })
  .strict();

const updateAccountSchema = z
  .object({
    displayName: z.string().trim().min(1).max(120).optional(),
    customUrl: z
      .string()
      .url()
      .max(4096)
      .refine(
        (url): boolean => new URL(url).protocol === 'https:',
        'Use an HTTPS URL.',
      )
      .optional(),
    headers: z.unknown().optional(),
    bearerToken: z.string().min(1).max(16384).nullable().optional(),
    expectedAccountId: z.string().trim().min(1).max(256).optional(),
    enabled: z.boolean().optional(),
    // Naming an account and making it the default (CAN-6226).
    label: z
      .string()
      .trim()
      .min(1)
      .max(ACCOUNT_MCP_LABEL_MAX_LENGTH)
      .nullable()
      .optional(),
    isDefault: z.literal(true).optional(),
  })
  .strict()
  .refine(
    (value): boolean =>
      value.displayName !== undefined ||
      value.customUrl !== undefined ||
      value.headers !== undefined ||
      value.bearerToken !== undefined ||
      value.enabled !== undefined ||
      value.label !== undefined ||
      value.isDefault !== undefined,
    'Nothing to update.',
  );

const serverRefIdSchema = z.string().max(256);
const configRefIdSchema = z.string().max(128);
const rewriteRefsSchema = z
  .object({
    from: z
      .array(
        z
          .object({
            serverId: serverRefIdSchema,
            configId: configRefIdSchema.optional(),
          })
          .strict(),
      )
      .min(1)
      .max(8),
    to: z
      .object({ serverId: serverRefIdSchema, configId: configRefIdSchema })
      .strict(),
    retire: z
      .object({ serverId: z.string(), fingerprint: z.string().min(1) })
      .strict()
      .optional(),
  })
  .strict();

/**
 * The rewrite request with every id checked: device ids, curated keys and
 * config ids by `validateId`, and `custom:<uuid>` keys and legacy
 * `account:<connectionId>` refs by `validateMcpServerRefId`.
 */
function parseRewriteRefsRequest(raw: unknown): RewriteMcpServerRefsRequest {
  const request = rewriteRefsSchema.parse(raw);
  for (const ref of request.from) {
    validateMcpServerRefId(ref.serverId, 'MCP server id');
    if (ref.configId !== undefined) validateId(ref.configId, 'MCP config id');
  }
  validateMcpServerRefId(request.to.serverId, 'MCP server id');
  validateId(request.to.configId, 'MCP config id');
  if (request.retire) {
    validateId(request.retire.serverId, 'MCP server id');
    if (!SAFE_ID_RE.test(request.retire.serverId)) {
      throw recordMcpRefRewriteFailure(
        new Error(`Invalid MCP server id: ${request.retire.serverId}`),
        'validation',
        'invalidRef',
      );
    }
    if (
      !request.from.some((ref) => ref.serverId === request.retire?.serverId)
    ) {
      throw recordMcpRefRewriteFailure(
        new Error('A retired MCP server must be one of the rewritten refs'),
        'validation',
        'retireNotRewritten',
      );
    }
  }
  return request;
}

export async function rewriteMcpServerRefsOutcome(
  raw: unknown,
): Promise<McpRefRewriteOutcome> {
  return captureMcpRefRewriteOutcome(async () => {
    let request: RewriteMcpServerRefsRequest;
    try {
      request = parseRewriteRefsRequest(raw);
    } catch (error) {
      recordMcpRefRewriteFailure(
        error,
        'validation',
        error instanceof z.ZodError ||
          error instanceof IdentifierValidationError
          ? 'invalidRef'
          : undefined,
      );
      throw error;
    }
    return request.retire
      ? removeServerAndOAuthTokensAfterMovingRefs(request, request.retire)
      : rewriteMcpServerRefs(request);
  });
}

function removalService(): McpConfigRemovalService {
  return new McpConfigRemovalService({
    repository: configRepository,
    clearConfigCredentials: takeMcpOAuthToken,
    removed: publishMcpServerRemoved,
  });
}

/** After a confirmed removal: harness installs and the inventory. */
async function publishMcpServerRemoved(serverId: string): Promise<void> {
  await forgetMcpServerHarnessInstalls(harnessInstallRecords, serverId).catch(
    (error: unknown) => {
      logMainProcessError('MCP harness install cleanup failed', error);
    },
  );
  await notifyConfigIndexChanged().catch((error: unknown) => {
    logMainProcessError('MCP inventory notification failed', error);
  });
}

/**
 * Forced removal runs on core-daemon (CAN-10223); main holds only the OAuth
 * tokens it clears between the daemon's custody and confirm steps.
 */
const forcedRemovalHost: ForcedRemovalHost = {
  repository: configRepository,
  daemon: {
    force: forceRemovalInDaemon,
    confirmCredentials: confirmRemovalCredentialsInDaemon,
  },
  clearCredentials: async (serverId, validateCurrent) => {
    await clearMcpOAuthTokensForServer(serverId, validateCurrent);
  },
  removed: publishMcpServerRemoved,
  warn: logMainProcessWarn,
  refreshPreferences: syncPreferencesFromAuthority,
};

/**
 * The uninstall fence on core-daemon: the receipt is complete and the
 * definition still absent, under main's server lease (CAN-10223).
 */
export function reconcileForcedDeviceMcpRemoval<T>(
  serverId: string,
  recoveryId: string,
  reconcile: () => Promise<T>,
): Promise<T> {
  return reconcileForcedRemoval(
    forcedRemovalHost,
    serverId,
    recoveryId,
    reconcile,
  );
}

/**
 * A finishing force belongs to exactly one pending uninstall of this server,
 * bound to this recovery and to the caller's workspace scope. Read-only: a
 * legacy intent without a scope takes the caller's only once the daemon
 * reports custody (`bindFinishDeviceMcpRemovalScope`).
 */
async function assertFinishDeviceMcpRemovalIntent(
  serverId: string,
  recoveryId: string,
  context?: WorkspaceContext,
): Promise<void> {
  const matching = (
    (await readPreferencesFile()).pendingInstalledItemUninstalls ?? []
  ).filter(
    (intent) =>
      intent.target.kind === 'mcp-server' &&
      intent.target.serverId === serverId,
  );
  if (matching.length !== 1)
    throw new Error('Device MCP uninstall recovery is ambiguous.');
  const pending = matching[0];
  if (
    pending.mcpRemoval?.version !== 1 ||
    pending.mcpRemoval.recoveryId !== recoveryId ||
    (pending.context !== undefined &&
      (context === undefined ||
        !isSameWorkspaceContext(pending.context, context)))
  )
    throw new Error(
      'Device MCP uninstall recovery belongs to another workspace scope.',
    );
}

/**
 * After the daemon reported custody for this recovery, a legacy intent
 * without a scope takes the finishing caller's, as base's `recordRecovery`
 * did once the receipt validated. Queued with other preference saves; it
 * changes nothing if the intent no longer matches or the scope changed.
 * True only when the intent ends scoped (bound here, or already scoped, which
 * the reconcile re-checks). Custody already committed, so a failed save is
 * logged, not thrown: the intent stays unscoped and resumable, and the caller
 * must not reconcile it unscoped.
 */
async function bindFinishDeviceMcpRemovalScope(
  serverId: string,
  recoveryId: string,
  context: WorkspaceContext,
  validateCurrent?: () => Promise<void>,
): Promise<boolean> {
  let scoped = false;
  try {
    await updatePreferencesFile(async (current) => {
      scoped = false;
      const entries = current.pendingInstalledItemUninstalls ?? [];
      const latest = entries.filter(
        (intent) =>
          intent.target.kind === 'mcp-server' &&
          intent.target.serverId === serverId,
      );
      const target = latest.length === 1 ? latest[0] : undefined;
      if (
        target === undefined ||
        target.mcpRemoval?.version !== 1 ||
        target.mcpRemoval.recoveryId !== recoveryId
      )
        return null;
      if (target.context !== undefined) {
        scoped = true;
        return null;
      }
      try {
        await validateCurrent?.();
      } catch {
        return null;
      }
      scoped = true;
      return {
        pendingInstalledItemUninstalls: entries.map((intent) =>
          intent === target ? { ...target, context } : intent,
        ),
      };
    });
    return scoped;
  } catch (error) {
    logMainProcessWarn('MCP uninstall scope could not be saved', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return false;
  }
}

export async function forceDeviceMcpRemoval(
  request: ForceMcpRemovalRequest,
  validateCurrent?: () => Promise<void>,
): Promise<ForceMcpRemovalResult> {
  const finishAdmission = request.finishUninstall
    ? await import('../installed-items/installed-item-admission').then(
        ({ captureInstalledItemMutationAdmission }) =>
          captureInstalledItemMutationAdmission(),
      )
    : undefined;
  const validateRepair =
    validateCurrent === undefined && finishAdmission?.admission === undefined
      ? undefined
      : async (): Promise<void> => {
          await validateCurrent?.();
          await finishAdmission?.admission?.validateCurrent();
        };
  if (request.finishUninstall && request.recoveryId) {
    await validateRepair?.();
    await assertFinishDeviceMcpRemovalIntent(
      request.serverId,
      request.recoveryId,
      finishAdmission?.context,
    );
  }
  const outcome = await runForcedRemoval(
    forcedRemovalHost,
    request,
    validateRepair,
  );
  const scoped =
    request.finishUninstall &&
    request.recoveryId !== undefined &&
    finishAdmission?.context !== undefined &&
    outcome.custody &&
    outcome.recoveryId === request.recoveryId
      ? await bindFinishDeviceMcpRemovalScope(
          request.serverId,
          request.recoveryId,
          finishAdmission.context,
          validateRepair,
        )
      : true;
  if (
    !request.finishUninstall ||
    outcome.status !== 'complete' ||
    !request.recoveryId
  )
    return outcome;
  // An unscoped legacy intent would prune outside the caller's workspace.
  if (!scoped) return { ...outcome, uninstall: 'pending' };
  try {
    const { installedItemService } =
      await import('../installed-items/installed-item-service');
    const reconciled = await installedItemService.finishDeviceMcpRemoval(
      request.serverId,
      request.recoveryId,
      finishAdmission?.context,
      validateRepair === undefined
        ? undefined
        : {
            requestedScope: finishAdmission?.admission.requestedScope ?? null,
            validateCurrent: validateRepair,
          },
    );
    return {
      ...outcome,
      uninstall: reconciled.removed.some(
        (target) =>
          target.kind === 'mcp-server' && target.serverId === request.serverId,
      )
        ? 'complete'
        : 'pending',
    };
  } catch {
    return { ...outcome, uninstall: 'pending' };
  }
}

/** Serialized device deletion; cloud connections retain their own credentials. */
export async function deleteMcpServer(id: string): Promise<void> {
  if (!id || !SAFE_ID_RE.test(id)) throw new Error('Invalid MCP server id.');
  await configRepository.withServerMutation(id, () =>
    deleteMcpServerAndOAuthTokens(id),
  );
}

/**
 * The window's device delete under the server lease (CAN-10242): the daemon
 * deletes, then main clears the server's sign-ins, which only main holds
 * (`readDeviceSignIns`, read before the send), and publishes every confirmed
 * delete. The in-process path clears its own before its unlink.
 */
async function deleteDeviceMcpServerAndOAuthTokens(
  id: string,
  windowCall: boolean,
): Promise<void> {
  await configRepository.withServerMutation(id, async () => {
    const signIns = await readDeviceSignIns(id);
    let servedByDaemon: boolean;
    try {
      ({ servedByDaemon } = await deleteMcpServerInDaemon(
        id,
        (admitted) => deleteMcpServerAndOAuthTokens(id, undefined, admitted),
        {
          windowCall,
          serializeDaemonCall: (fn) =>
            configRepository.withExternalDiskMutation(fn),
          revisionOnePreflight: async () => {
            await prepareStrictDeviceRemoval(id);
          },
        },
      ));
    } catch (error) {
      // A refused, unavailable or unconfirmed delete leaves the stored
      // sign-in untouched (CAN-9913 7.11ap). An unconfirmed one keeps the
      // route's rejection; its outcome is effects-unknown, never "failed".
      if (isUnconfirmedMcpServerWrite(error))
        throw recordMcpRefRewriteFailure(
          error,
          'serverUnlink',
          mcpRemovalIncompleteCode('serverUnlink', false),
        );
      if (!(error instanceof McpOrdinaryRemovalError)) throw error;
      throw recordedRemovalFailure(error);
    }
    if (!servedByDaemon) return;
    try {
      await finishDaemonRemoval(id, signIns);
    } catch (error) {
      if (!(error instanceof McpOrdinaryRemovalError)) throw error;
      throw recordedRemovalFailure(error);
    }
  });
}

/**
 * The typed outcome of the window's device delete (CAN-8607, absorbed by
 * CAN-10242): the same steps, run once. The legacy IPC result and its
 * unmarked rejection are unchanged.
 */
export function deleteMcpServerOutcome(
  id: string,
  windowCall: boolean,
): Promise<McpServerDeleteOutcome> {
  return captureMcpServerDeleteOutcome(async () => {
    if (!id || !SAFE_ID_RE.test(id))
      throw recordMcpRefRewriteFailure(
        new Error(`Invalid MCP server id: ${id}`),
        'validation',
        'invalidRef',
      );
    await deleteDeviceMcpServerAndOAuthTokens(id, windowCall);
    return { deleted: true };
  });
}

async function prepareStrictDeviceRemoval(id: string): Promise<McpRemovalPlan> {
  try {
    return await configRepository.prepareRemoval(id);
  } catch (error) {
    const refusal = new McpOrdinaryRemovalError(
      'preflight',
      'none',
      'preflight_refused',
    );
    throw recordMcpRefRewriteFailure(
      refusal,
      'removalPreflight',
      'removalRefused',
      [error],
    );
  }
}

/** The removal failure as the reference rewrite and delete outcomes record it. */
function recordedRemovalFailure(
  error: McpOrdinaryRemovalError,
): McpOrdinaryRemovalError {
  const phase =
    error.phase === 'preflight'
      ? 'removalPreflight'
      : error.phase === 'revalidation'
        ? 'removalRevalidation'
        : error.phase;
  return recordMcpRefRewriteFailure(
    error,
    phase,
    error.phase === 'preflight' && error.effects === 'none'
      ? 'removalRefused'
      : mcpRemovalIncompleteCode(phase, error.serverUnlinked),
  );
}

/** `admitted` is the route's admission, checked again up to the first publication. */
async function deleteMcpServerAndOAuthTokens(
  id: string,
  prepared?: McpRemovalPlan,
  admitted?: () => void,
): Promise<void> {
  const plan = prepared ?? (await prepareStrictDeviceRemoval(id));
  try {
    await removalService().removeWithinLease(plan, undefined, admitted);
  } catch (error) {
    if (!(error instanceof McpOrdinaryRemovalError)) throw error;
    throw recordedRemovalFailure(error);
  }
}

/** An installed plugin's sign-in server id: half a sha256 hex digest (`plugin-mcp-auth.ts`). */
const PLUGIN_SIGN_IN_SERVER_ID_RE = /^[0-9a-f]{32}$/;

/**
 * Which sign-ins a daemon delete of this id clears afterwards (CAN-10242),
 * read under the server lease before the send. Product device ids are UUIDs
 * and an installed plugin's sign-in server id is 32 hex digits, so only a
 * 32-hex id can be shared with a plugin: any other id clears server-wide.
 * A 32-hex id clears exactly the config ids of the device definition read
 * here, so a plugin that signed in under the same id keeps its sign-in. Null
 * when no definition could be read (a retry after a lost reply): the clear is
 * then reported as not done (`signInNotCleared`), never guessed.
 */
type DeviceSignIns =
  | { readonly scope: 'server' }
  | { readonly scope: 'configs'; readonly configIds: readonly string[] }
  | null;

async function readDeviceSignIns(serverId: string): Promise<DeviceSignIns> {
  if (!PLUGIN_SIGN_IN_SERVER_ID_RE.test(serverId)) return { scope: 'server' };
  const configIds = await configRepository
    .readDefinitionConfigIds(serverId)
    .catch((): null => null);
  return configIds === null ? null : { scope: 'configs', configIds };
}

/** True only once every sign-in `signIns` names is cleared. */
async function clearDeviceSignIns(
  serverId: string,
  signIns: DeviceSignIns,
): Promise<boolean> {
  if (signIns === null) return false;
  if (signIns.scope === 'server') {
    await clearMcpOAuthTokensForServer(serverId);
    return true;
  }
  const cleared = await Promise.allSettled(
    signIns.configIds.map((configId) => clearMcpOAuthToken(serverId, configId)),
  );
  return cleared.every(
    (entry) => entry.status === 'fulfilled' && entry.value === true,
  );
}

/**
 * After a daemon delete committed: clear the server's sign-ins, then publish
 * the removal, then report a clear that failed or could not run (CAN-10242).
 * The daemon removes first and main clears after, the reverse of the
 * in-process order, so the failure says the server is already removed.
 */
async function finishDaemonRemoval(
  serverId: string,
  signIns: DeviceSignIns,
): Promise<void> {
  const cleared = await clearDeviceSignIns(serverId, signIns).catch(
    (): boolean => false,
  );
  await publishMcpServerRemoved(serverId);
  if (!cleared)
    throw new McpOrdinaryRemovalError(
      'tokenClear',
      'unknown',
      'credentials_failed',
      true,
    );
}

/** The delete precondition for what a plan saw: that definition, or none. */
function planPrecondition(
  source: McpRemovalPlan['source'],
): CatalogMcpServerDeletePrecondition {
  return source === null ? { absentOnly: true } : { source };
}

/**
 * Moves references and retires the device server as one step: nothing is
 * rewritten or removed unless the server file is still the one the caller saw.
 */
async function removeServerAndOAuthTokensAfterMovingRefs(
  request: RewriteMcpServerRefsRequest,
  retire: NonNullable<RewriteMcpServerRefsRequest['retire']>,
): Promise<RewriteMcpServerRefsResponse> {
  return configRepository.withServerMutation(retire.serverId, async () => {
    const current = await inMcpRefRewritePhase('retirementGuard', () =>
      readServer(retire.serverId).then(
        async ({ server }) =>
          (await resolveStandaloneHttpHandler(server.definition)) === 'canopy'
            ? // The caller fingerprints the reply it saw, which carries
              // references; any save also moves `updatedAt`.
              stableStringify(projectMcpServerData(server))
            : undefined,
        (): undefined => undefined,
      ),
    );
    if (current !== retire.fingerprint) {
      return {
        globalDefaults: false,
        workspaces: 0,
        chats: 0,
        retired: 'changed',
      };
    }
    // Refusal precedes reference changes; the same plan is revalidated after them.
    const removalPlan = await prepareStrictDeviceRemoval(retire.serverId);
    const result = await rewriteMcpServerRefs({
      from: request.from,
      to: request.to,
    });
    const stillCurrent = await inMcpRefRewritePhase('retirementGuard', () =>
      readServer(retire.serverId).then(
        ({ server }) =>
          stableStringify(projectMcpServerData(server)) === retire.fingerprint,
        (): boolean => false,
      ),
    );
    if (!stillCurrent) return { ...result, retired: 'changed' };
    await deleteMcpServerAndOAuthTokens(retire.serverId, removalPlan);
    return { ...result, retired: 'removed' };
  });
}

// ---------------------------------------------------------------------------
// Security — command allowlist and dangerous flag detection
// ---------------------------------------------------------------------------

const DANGEROUS_FLAGS = new Set([
  '--eval',
  '-e',
  '-c',
  '--exec',
  '--import',
  '-p',
  '--print',
  '--input-type=module',
  '--experimental-loader',
  '--require',
  '-r',
]);

const SHELL_METACHARACTERS = [
  '&',
  '|',
  '>',
  '<',
  '^',
  '%',
  ';',
  '$',
  '`',
  '\n',
  '\r',
];

/**
 * Validate that a command is in the safe allowlist.
 * Rejects commands containing path separators.
 */
export function isCommandSafe(command: string | undefined): boolean {
  return isMcpServerCommandAllowed(command);
}

/** The refusal for a command `isCommandSafe` rejects, for the person adding it. */
function commandRefusal(command: string): string {
  return mcpServerCommandRefusal(command) ?? `${command} can't start a server.`;
}

/**
 * Validate that args don't contain dangerous interpreter flags or shell metacharacters.
 */
export function areArgsSafe(args: string[] | undefined): boolean {
  if (!args || args.length === 0) return true;
  if (args.some((arg) => DANGEROUS_FLAGS.has(arg))) return false;
  if (
    args.some((arg) => SHELL_METACHARACTERS.some((char) => arg.includes(char)))
  ) {
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

async function notifyConfigIndexChanged(): Promise<void> {
  // Publication already succeeded; notification errors must not invite a replay.
  try {
    notifyDesktopInventoryChanged(['mcp_servers']);
    const { notifyInstalledItemsChanged } =
      await import('../installed-items/installed-item-events');
    notifyInstalledItemsChanged();
  } catch (error) {
    logMainProcessError('MCP inventory notification failed', error);
  }
}

/**
 * Read and normalize one persisted standalone MCP server file.
 *
 * Exported for the read-only portal catalog service
 * (`services/plugin-catalog-service.ts`), which REDACTS the result before it
 * leaves the desktop (auth tokens, env var values, OAuth secrets, header
 * values are stripped). Callers must never forward the raw `McpServerFile`
 * across a remote boundary. `getMcpServerFilePath` validates the id, so a
 * hostile id cannot escape the mcp-servers directory.
 */
export function readServer(id: string): Promise<McpServerFile> {
  return configRepository.readServer(id);
}

function validatePluginOAuthTarget(target: StartMcpOAuthPluginTarget): void {
  if (
    target.provider !== undefined &&
    target.provider !== 'claude' &&
    target.provider !== 'codex'
  ) {
    throw new Error('Invalid plugin provider.');
  }
  if (target.marketplaceId.trim().length === 0) {
    throw new Error('Invalid plugin marketplace id.');
  }
  if (target.pluginName.trim().length === 0) {
    throw new Error('Invalid plugin name.');
  }
  if (target.serverName.trim().length === 0) {
    throw new Error('Invalid plugin MCP server name.');
  }
}

async function resolvePluginOAuthTarget(
  target: StartMcpOAuthPluginTarget,
): Promise<
  PluginHttpMcpServerForAuth & {
    identity: PluginMcpAuthIdentity;
    rawValue: Record<string, unknown>;
  }
> {
  validatePluginOAuthTarget(target);
  const cacheResult = await loadMarketplaces();
  const marketplaces =
    cacheResult.success && cacheResult.data
      ? cacheResult.data.marketplaces
      : [];
  const marketplace = marketplaces.find(
    (entry) => entry.id === target.marketplaceId,
  );
  if (!marketplace) {
    throw new Error(`Marketplace "${target.marketplaceId}" not found.`);
  }

  const plugin = marketplace.plugins.find(
    (entry) => entry.name === target.pluginName,
  );
  if (!plugin) {
    throw new Error(
      `Plugin "${target.pluginName}" not found in marketplace "${target.marketplaceId}".`,
    );
  }

  const warnings: string[] = [];
  const pluginPath = await resolvePluginInfoPath(
    plugin,
    marketplace,
    warnings,
    true,
    target.provider,
  );
  if (!pluginPath) {
    throw new Error(warnings[0] ?? 'Plugin is not available locally.');
  }

  const primaryPath = await resolvePluginAuthPrimaryPath(
    plugin,
    marketplace,
    target.provider,
    warnings,
  );
  const entry = (
    await readPluginMcpAuthEntries(
      pluginPath,
      target.marketplaceId,
      target.pluginName,
      target.provider,
      primaryPath,
    )
  ).find((entry) => entry.serverName === target.serverName);
  if (!entry) {
    throw new Error(
      `MCP server "${target.serverName}" not found in plugin "${target.pluginName}".`,
    );
  }

  const pluginServer = buildPluginHttpMcpServerForAuth(
    entry.identity,
    entry.rawValue,
    true,
  );
  if (!pluginServer) {
    throw new Error('OAuth is only supported for HTTP MCP servers.');
  }
  return {
    ...pluginServer,
    identity: entry.identity,
    rawValue: entry.rawValue,
  };
}

/**
 * Whether Connect ends here: discovery positively found no sign-in. A stored
 * token keeps inventory offering Reconnect, and a health check can see a 401
 * past an open `initialize`, so either one keeps the real flow.
 */
async function discoverLoginProbe(
  probeInputs: { url: string; headers: Record<string, string> } | null,
  definition: McpServerDefinitionData,
  config: McpServerConfigData,
): Promise<McpOAuthLogin['probe']> {
  if (!probeInputs) return { kind: 'required' };
  const probe = await probeMcpHttpOAuthRequirement(
    probeInputs.url,
    probeInputs.headers,
  );
  if (probe.requirement !== 'none') return { kind: 'required' };
  const needsAuth = getMcpServerHealth(definition.id)?.status === 'needs_auth';
  // A tools challenge already requires authorization, so don't touch storage.
  const auth = needsAuth
    ? undefined
    : await getMcpOAuthAuthStatusForDefinition(definition, config);
  return {
    kind: 'open',
    needsAuth,
    hasStoredToken: auth?.hasStoredToken === true,
  };
}

/** Non-secret parts of an HTTP server URL: never a path, query, or credentials. */
function urlIndexFields(url: string | undefined): {
  urlHost?: string;
  urlScheme?: string;
} {
  if (!url) return {};
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return {};
  }
  if (!parsed.hostname) return {};
  return {
    urlHost: parsed.hostname,
    urlScheme: parsed.protocol.replace(/:$/, ''),
  };
}

function lacksUrlIndexFields(entry: McpServerIndexEntry): boolean {
  return (
    entry.type === 'http' &&
    (entry.urlHost === undefined || entry.urlScheme === undefined)
  );
}

/**
 * Index entries written before `urlHost`/`urlScheme` existed carry neither, so
 * a custom HTTPS row would never be promotable. Derive them from the stored
 * definition for just those rows and persist the result once. Both read paths
 * omit confirmed-absent device definitions before adding account rows.
 */
async function readIndexWithUrlBackfill(): Promise<McpServersIndexFile> {
  let backfilled;
  try {
    backfilled = await configRepository.backfill(
      lacksUrlIndexFields,
      (server) =>
        server.definition.type === 'http'
          ? urlIndexFields(server.definition.url)
          : {},
    );
  } catch (error) {
    if (!(error instanceof McpConfigStateError)) throw error;
    // Display fallback only: the refused index is never rewritten from it.
    logMainProcessWarn('MCP index backfill refused', error.detail);
    return withNormalizedCreatedAt(
      await configRepository.readIndexForPresentation(),
    );
  }
  if (backfilled.changed) await notifyConfigIndexChanged();
  return withNormalizedCreatedAt(backfilled.index);
}

/**
 * CAN-5239: the date each row stores, an invalid one as unknown. Rows written
 * before the index carried it stay undated; nothing is read or written here.
 */
function withNormalizedCreatedAt(
  index: McpServersIndexFile,
): McpServersIndexFile {
  const servers = index.servers.map((entry): McpServerIndexEntry => {
    // The display fallback keeps rows it cannot classify, null ones included.
    const row: unknown = entry;
    if (typeof row !== 'object' || row === null || Array.isArray(row))
      return entry;
    if (entry.createdAt === undefined) return entry;
    const createdAt = normalizeInstalledAt(entry.createdAt);
    if (createdAt === entry.createdAt) return entry;
    const next: McpServerIndexEntry = { ...entry };
    delete next.createdAt;
    return createdAt ? { ...next, createdAt } : next;
  });
  return { ...index, servers };
}

async function readIndexReadOnly(): Promise<McpServersIndexFile> {
  return withNormalizedCreatedAt(
    await configRepository.readIndexForPresentation(),
  );
}

/**
 * The device index with its URL backfill, which the daemon writes
 * (CAN-10242). `readInProcess` answers where the daemon can't serve it; the
 * backfill that writes stays its default only until W2b.
 */
async function loadDeviceMcpServerIndex(
  windowCall: boolean,
  readInProcess: () => Promise<McpServersIndexFile> = readIndexWithUrlBackfill,
): Promise<McpServersIndexFile> {
  const { value } = await loadMcpServerIndexInDaemon(
    async () => ({ index: await readInProcess(), backfilled: false }),
    {
      windowCall,
      serializeDaemonCall: (fn) =>
        configRepository.withExternalDiskMutation(fn),
    },
  );
  if (value.backfilled) await notifyConfigIndexChanged();
  return value.index;
}

/**
 * The MCP index the window's list shows, account connections included. The
 * Orchestrator's read host lists it too, so its backfill runs on the daemon
 * only. The host listed in process before, so wherever the daemon can't answer
 * (down, a lost reply, a reply stricter than the stored index) it lists
 * read-only instead; a lost reply may follow the daemon's own backfill.
 */
export async function readMcpServersIndexForPresentation(): Promise<McpServersIndexFile> {
  let device: McpServersIndexFile;
  try {
    device = await loadDeviceMcpServerIndex(false, readIndexReadOnly);
  } catch (error) {
    logMainProcessWarn('MCP index listed read-only after a daemon failure', {
      error: error instanceof Error ? error.message : String(error),
    });
    device = await readIndexReadOnly();
  }
  return withAccountMcpInventory(device);
}

export function toIndexEntry(
  server: McpServerData,
  effectiveHttpAuthHandler: McpHttpAuthHandler = server.definition
    .httpAuthHandler ?? DEFAULT_MCP_HTTP_AUTH_HANDLER,
): McpServerIndexEntry {
  const configs: McpServerConfigSummary[] = server.configs.map((c) => ({
    id: c.id,
    name: c.name,
    enabled: c.enabled,
  }));
  const urlFields =
    server.definition.type === 'http'
      ? urlIndexFields(server.definition.url)
      : {};
  const createdAt = normalizeInstalledAt(server.definition.createdAt);
  return {
    id: server.definition.id,
    name: server.definition.name,
    description: server.definition.description,
    type: server.definition.type,
    configs,
    ...(server.definition.curated?.logoUrl
      ? { logoUrl: server.definition.curated.logoUrl }
      : {}),
    ...(server.definition.curated?.key
      ? { curatedKey: server.definition.curated.key }
      : {}),
    ...urlFields,
    ...(server.definition.type === 'http' &&
    effectiveHttpAuthHandler === 'account'
      ? { scope: 'account' as const, authHandler: 'account' as const }
      : {}),
    ...(createdAt ? { createdAt } : {}),
    updatedAt: server.definition.updatedAt,
  };
}

// ---------------------------------------------------------------------------
// Health check helpers
// ---------------------------------------------------------------------------

/**
 * Merge a specific config into a definition to produce a
 * fully-resolved definition for testing purposes.
 */
function validateCommandDefinition(
  definition: McpServerDefinitionData,
  configs: McpServerConfigData[],
): void {
  if (!definition.command) {
    throw new Error('Command server command is required');
  }
  if (!isCommandSafe(definition.command)) {
    throw new Error(commandRefusal(definition.command));
  }
  if (!areArgsSafe(definition.args)) {
    throw new Error(
      'Command args contain dangerous flags or shell metacharacters',
    );
  }
  for (const config of configs) {
    if (!areArgsSafe(config.extraArgs)) {
      throw new Error(
        `Config '${config.name}' args contain dangerous flags or shell metacharacters`,
      );
    }
  }
}

function validateHttpDefinition(definition: McpServerDefinitionData): void {
  if (!definition.url?.trim()) {
    throw new Error('HTTP server URL is required');
  }
  let parsed: URL;
  try {
    parsed = new URL(definition.url);
  } catch {
    throw new Error('HTTP server URL is not a valid URL');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('HTTP server URL must use http:// or https://');
  }
}

function validateOAuthDefinition(definition: McpServerDefinitionData): void {
  if (!definition.oauth) {
    return;
  }

  if (definition.type !== 'http') {
    throw new Error('OAuth is only supported for HTTP MCP servers.');
  }

  if (
    definition.oauth.clientId !== undefined &&
    typeof definition.oauth.clientId !== 'string'
  ) {
    throw new Error('OAuth client ID must be a string.');
  }

  if (
    definition.oauth.clientSecret !== undefined &&
    typeof definition.oauth.clientSecret !== 'string'
  ) {
    throw new Error('OAuth client secret must be a string.');
  }

  if (
    definition.oauth.callbackPort !== undefined &&
    (!Number.isInteger(definition.oauth.callbackPort) ||
      definition.oauth.callbackPort < 1 ||
      definition.oauth.callbackPort > 65_535)
  ) {
    throw new Error('OAuth callback port must be an integer from 1 to 65535.');
  }

  if (
    typeof definition.oauth.clientSecret === 'string' &&
    definition.oauth.clientSecret.trim().length > 0
  ) {
    throw new Error(
      'Standalone MCP OAuth client secrets are not supported because they would be stored unencrypted.',
    );
  }

  if (
    definition.oauth.scopes !== undefined &&
    (!Array.isArray(definition.oauth.scopes) ||
      definition.oauth.scopes.some((scope) => typeof scope !== 'string'))
  ) {
    throw new Error('OAuth scopes must be an array of strings.');
  }

  if (
    definition.oauth.usePkce !== undefined &&
    typeof definition.oauth.usePkce !== 'boolean'
  ) {
    throw new Error('OAuth PKCE setting must be a boolean.');
  }

  try {
    if (definition.oauth.authorizationUrl !== undefined) {
      const authorizationUrl = new URL(definition.oauth.authorizationUrl);
      if (!['http:', 'https:'].includes(authorizationUrl.protocol)) {
        throw new Error('Invalid OAuth URL protocol');
      }
    }
    if (definition.oauth.tokenUrl !== undefined) {
      const tokenUrl = new URL(definition.oauth.tokenUrl);
      if (!['http:', 'https:'].includes(tokenUrl.protocol)) {
        throw new Error('Invalid OAuth URL protocol');
      }
    }
  } catch {
    throw new Error(
      'OAuth authorization and token URLs must be valid HTTP or HTTPS URLs.',
    );
  }
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * MCP's stdio transport is newline-delimited JSON-RPC: one message per line,
 * with no embedded newlines (CAN-6510).
 */
function encodeMcpMessage(message: Record<string, unknown>): string {
  return `${JSON.stringify(message)}\n`;
}

interface ParsedMcpMessages {
  messages: { message: Record<string, unknown>; bytes: number }[];
  remaining: Buffer;
}

/**
 * Reads the complete lines in `buffer`. A line that isn't a JSON object is
 * skipped, as the official SDK's transport does, and the rest is kept.
 */
function parseMcpMessages(buffer: Buffer): ParsedMcpMessages {
  const messages: ParsedMcpMessages['messages'] = [];
  let remaining = buffer;
  for (
    let end = remaining.indexOf(0x0a);
    end !== -1;
    end = remaining.indexOf(0x0a)
  ) {
    const line = remaining.subarray(0, end).toString('utf8').trim();
    remaining = remaining.subarray(end + 1);
    if (line.length === 0) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (isJsonObject(parsed))
        messages.push({ message: parsed, bytes: end + 1 });
    } catch {
      // Not a JSON-RPC message; keep reading the stream.
    }
  }
  return { messages, remaining };
}

interface ResolvedTestDefinition {
  baseDefinition: McpServerDefinitionData;
  definition: McpServerDefinitionData;
  envVars: Record<string, string>;
  config?: McpServerConfigData;
}

/**
 * Resolve a definition for health/connection testing,
 * optionally merging a config by id.
 */
async function resolveDefinitionForTest(
  serverId: string,
  configId?: string,
): Promise<ResolvedTestDefinition> {
  const file = await readServer(serverId);
  const { definition, configs } = file.server;
  const config = configId
    ? configs.find((candidate) => candidate.id === configId)
    : (configs.find((candidate) => candidate.enabled) ?? configs[0]);
  if (!config) {
    if (
      definition.type === 'http' &&
      (await resolveStandaloneHttpHandler(definition)) === 'account'
    ) {
      throw new Error('Account MCP connection requires a config.');
    }
    if (configId) {
      throw new Error(`Config ${configId} not found on server ${serverId}`);
    }
    return { baseDefinition: definition, definition, envVars: {} };
  }
  return {
    baseDefinition: definition,
    definition: mergeConfigIntoDefinition(definition, config),
    envVars: config.envVars,
    config,
  };
}

export async function resolveStandaloneHttpHandler(
  definition: McpServerDefinitionData,
  options?: McpServerReadOptions,
): Promise<McpHttpAuthHandler> {
  const preferences = await readPreferencesFile();
  return getMcpHttpAuthDefault(
    definition,
    await readMcpAccountIndexEntry(definition.id, options),
    preferences.mcpHttpAuthDefaultHandler ?? DEFAULT_MCP_HTTP_AUTH_HANDLER,
  );
}

async function checkHttpHealth(
  serverId: string,
  configId: string | undefined,
  def: McpServerDefinitionData,
  startTime: number,
): Promise<McpServerHealthCheckResult> {
  if (!def.url) {
    return {
      serverId,
      configId,
      status: 'unhealthy',
      message: 'No URL configured',
      checkedAt: new Date().toISOString(),
    };
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: MCP_ACCEPT_HEADER,
      ...(def.headers ?? {}),
    };

    const response = await fetchWithSafeRedirects(
      def.url,
      headers,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'canopy-health-check', version: '1.0.0' },
        },
      },
      controller.signal,
      'initialize',
    );

    clearTimeout(timeout);
    // Only the status verdict matters; an SSE body would otherwise stay open.
    await response.body?.cancel().catch(() => undefined);
    const responseTime = Date.now() - startTime;

    let status: 'healthy' | 'unhealthy' | 'needs_auth';
    let message: string;

    if (response.ok) {
      status = 'healthy';
      message = 'Server is responding';
    } else if (response.status === 401 || response.status === 403) {
      status = 'needs_auth';
      message =
        response.status === 401
          ? 'Authentication required'
          : 'Access forbidden';
    } else {
      status = 'unhealthy';
      message = `HTTP ${String(response.status)}: ${response.statusText}`;
    }

    return {
      serverId,
      configId,
      status,
      statusCode: response.status,
      message,
      responseTime,
      checkedAt: new Date().toISOString(),
    };
  } catch (error: unknown) {
    const responseTime = Date.now() - startTime;
    const errorMessage =
      error instanceof Error ? error.message : 'Unknown error';

    let message = errorMessage;
    if (errorMessage.includes('abort') || errorMessage.includes('timeout')) {
      message = 'Connection timed out';
    } else if (errorMessage.includes('ECONNREFUSED')) {
      message = 'Connection refused - server may be down';
    } else if (errorMessage.includes('ENOTFOUND')) {
      message = 'Server not found - check URL';
    }

    return {
      serverId,
      configId,
      status: 'unhealthy',
      message,
      responseTime,
      checkedAt: new Date().toISOString(),
    };
  }
}

async function checkCommandHealth(
  serverId: string,
  configId: string | undefined,
  def: McpServerDefinitionData,
  startTime: number,
): Promise<McpServerHealthCheckResult> {
  if (!def.command) {
    return {
      serverId,
      configId,
      status: 'unhealthy',
      message: 'No command configured',
      checkedAt: new Date().toISOString(),
    };
  }

  if (!isCommandSafe(def.command)) {
    return {
      serverId,
      configId,
      status: 'unhealthy',
      message: commandRefusal(def.command),
      checkedAt: new Date().toISOString(),
    };
  }

  if (!areArgsSafe(def.args)) {
    return {
      serverId,
      configId,
      status: 'unhealthy',
      message: 'Args contain dangerous flags or shell metacharacters',
      checkedAt: new Date().toISOString(),
    };
  }

  const command = def.command;

  return new Promise<McpServerHealthCheckResult>((resolve) => {
    const lookupCmd = process.platform === 'win32' ? 'where' : 'which';
    const proc = spawnMcpConnectionProbe(lookupCmd, [command], {
      timeout: 5000,
      windowsHide: true,
    });

    let found = false;

    proc.stdout.on('data', () => {
      found = true;
    });

    proc.on('error', (error: Error) => {
      const responseTime = Date.now() - startTime;
      const errCode = (error as NodeJS.ErrnoException).code;
      let message = `Failed to check command '${command}'`;

      if (errCode === 'ENOENT') {
        message = `System utility '${lookupCmd}' not found. Check system PATH configuration.`;
      } else if (errCode === 'EACCES') {
        message = `Permission denied checking command '${command}'`;
      }

      resolve({
        serverId,
        configId,
        status: 'unhealthy',
        message,
        responseTime,
        checkedAt: new Date().toISOString(),
      });
    });

    proc.on('close', (code) => {
      const responseTime = Date.now() - startTime;

      if (code === 0 || found) {
        resolve({
          serverId,
          configId,
          status: 'healthy',
          message: `Command '${command}' found`,
          responseTime,
          checkedAt: new Date().toISOString(),
        });
      } else {
        resolve({
          serverId,
          configId,
          status: 'unhealthy',
          message: `Command '${command}' not found in PATH`,
          responseTime,
          checkedAt: new Date().toISOString(),
        });
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Connection test helpers
// ---------------------------------------------------------------------------

async function testHttpConnection(
  serverId: string,
  configId: string | undefined,
  def: McpServerDefinitionData,
  startTime: number,
): Promise<McpServerTestConnectionResult> {
  if (!def.url) {
    return {
      serverId,
      configId,
      success: false,
      message: 'No URL configured',
    };
  }

  try {
    const tools = await discoverHttpTools(def);
    const responseTime = Date.now() - startTime;

    return {
      serverId,
      configId,
      success: true,
      message:
        tools.length > 0
          ? `Connected successfully, ${String(tools.length)} tools available`
          : 'Connected successfully',
      tools,
      responseTime,
    };
  } catch (error: unknown) {
    const responseTime = Date.now() - startTime;
    const errorMessage =
      error instanceof Error ? error.message : 'Unknown error';

    if (error instanceof McpToolDiscoveryError) {
      const endpointReachable = error.phase === 'tools';
      if (error.kind === 'auth') {
        return {
          serverId,
          configId,
          success: false,
          message: 'Authentication failed',
          error: error.message,
          endpointReachable,
          responseTime,
        };
      }
      if (error.kind === 'http') {
        return {
          serverId,
          configId,
          success: false,
          message: 'Server returned error',
          error: error.message,
          endpointReachable,
          responseTime,
        };
      }
      if (error.kind === 'rpc') {
        return {
          serverId,
          configId,
          success: false,
          message: 'MCP error',
          error: error.message,
          endpointReachable,
          responseTime,
        };
      }
      if (error.kind === 'tools-http') {
        return {
          serverId,
          configId,
          success: false,
          message: 'MCP tools/list failed',
          error: error.message,
          endpointReachable,
          responseTime,
        };
      }
      if (error.kind === 'invalid') {
        return {
          serverId,
          configId,
          success: false,
          message: error.message,
          endpointReachable,
          responseTime,
        };
      }
    }

    let message = 'Connection failed';
    if (
      (error instanceof McpToolDiscoveryError && error.kind === 'timeout') ||
      errorMessage.includes('abort') ||
      errorMessage.includes('timeout')
    ) {
      message = 'Connection timed out';
    } else if (errorMessage.includes('ECONNREFUSED')) {
      message = 'Connection refused - server may be down';
    } else if (errorMessage.includes('ENOTFOUND')) {
      message = 'Server not found - check URL';
    }

    return {
      serverId,
      configId,
      success: false,
      message,
      error: errorMessage,
      ...(error instanceof McpToolDiscoveryError
        ? { endpointReachable: error.phase === 'tools' }
        : {}),
      responseTime,
    };
  }
}

async function ensureMcpProxyStartedForOAuth(): Promise<number> {
  const preferences = await readPreferencesFile();
  const proxy = getMcpHttpProxyService();
  await proxy.ensureStarted(preferences.mcpProxyPort);
  return proxy.getPort() ?? preferences.mcpProxyPort;
}

/**
 * The callback port of a sign-in: a remote one is caught on the controller
 * (CAN-7788), so this computer's proxy is not started for it; its running
 * or configured port still names the redirect.
 */
async function mcpOAuthCallbackPort(remote: boolean): Promise<number> {
  if (!remote) return ensureMcpProxyStartedForOAuth();
  const preferences = await readPreferencesFile();
  return getMcpHttpProxyService().getPort() ?? preferences.mcpProxyPort;
}

async function testCommandConnection(
  serverId: string,
  configId: string | undefined,
  def: McpServerDefinitionData,
  startTime: number,
  envVars: Record<string, string>,
): Promise<McpServerTestConnectionResult> {
  if (!def.command) {
    return {
      serverId,
      configId,
      success: false,
      message: 'No command configured',
    };
  }

  if (!isCommandSafe(def.command)) {
    return {
      serverId,
      configId,
      success: false,
      message: commandRefusal(def.command),
    };
  }

  if (!areArgsSafe(def.args)) {
    return {
      serverId,
      configId,
      success: false,
      message: 'Args contain dangerous flags or shell metacharacters',
    };
  }

  const command = def.command;
  const args = def.args ?? [];

  return new Promise<McpServerTestConnectionResult>((resolve) => {
    const proc = spawnMcpConnectionProbe(command, args, {
      timeout: 15_000,
      env: { ...process.env, ...sanitizeEnvVars(envVars) },
      windowsHide: true,
    });

    let stdoutBuffer: Buffer = Buffer.alloc(0);
    let stderr = '';
    let resolved = false;
    // After a good initialize the server is reachable, so any later failure
    // is a tool-discovery failure, not an outage (as for HTTP servers).
    let initialized = false;
    const afterInitialize = (): { endpointReachable?: true } =>
      initialized ? { endpointReachable: true } : {};

    const timeoutId = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        proc.kill();
        const responseTime = Date.now() - startTime;
        resolve({
          serverId,
          configId,
          success: false,
          message: initialized
            ? 'MCP tools/list failed'
            : 'Connection timed out',
          ...(initialized ? { error: 'tools/list timed out' } : {}),
          ...afterInitialize(),
          responseTime,
        });
      }
    }, 15_000);

    const pending = new Map<
      number,
      { answer: (page: McpToolsPage) => void; fail: (error: Error) => void }
    >();
    const failPending = (error: Error): void => {
      for (const { fail } of pending.values()) fail(error);
      pending.clear();
    };
    const send = (message: Record<string, unknown>): void => {
      proc.stdin.write(encodeMcpMessage(message));
    };
    const request = (
      message: { id: number } & Record<string, unknown>,
    ): Promise<McpToolsPage> =>
      new Promise<McpToolsPage>((answer, fail) => {
        pending.set(message.id, { answer, fail });
        send(message);
      });

    proc.stdout.on('data', (data: Buffer) => {
      stdoutBuffer = Buffer.concat([stdoutBuffer, data]);
      const parsed = parseMcpMessages(stdoutBuffer);
      stdoutBuffer = parsed.remaining;
      if (stdoutBuffer.length > MCP_DISCOVERY_MAX_RESPONSE_BYTES) {
        failConnection(
          new Error(
            `MCP server output exceeds ${String(MCP_DISCOVERY_MAX_RESPONSE_BYTES)} bytes without a newline`,
          ),
          'MCP server sent an invalid response',
        );
        return;
      }
      for (const { message, bytes } of parsed.messages) {
        const id = message['id'];
        if (typeof message['method'] === 'string') {
          // The server's own request, which may reuse a pending id: answer
          // ping, refuse anything else. Notifications need no answer.
          if (typeof id === 'number' || typeof id === 'string')
            send(
              message['method'] === 'ping'
                ? { jsonrpc: '2.0', id, result: {} }
                : {
                    jsonrpc: '2.0',
                    id,
                    error: { code: -32601, message: 'Method not found' },
                  },
            );
          continue;
        }
        if (!('result' in message) && !('error' in message)) continue;
        const entry = typeof id === 'number' ? pending.get(id) : undefined;
        if (!entry || typeof id !== 'number') continue;
        pending.delete(id);
        entry.answer({ message, responseBytes: bytes });
      }
    });

    const finish = (result: McpServerTestConnectionResult): void => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timeoutId);
      proc.kill();
      resolve(result);
    };

    const exchange = async (): Promise<void> => {
      const init = (
        await request({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: {
              name: 'canopy-health-check',
              version: '1.0.0',
            },
          },
        })
      ).message;
      const initResult = init?.['result'];
      if (!isJsonObject(initResult)) {
        const rpcError = init?.['error'];
        finish({
          serverId,
          configId,
          success: false,
          message: 'MCP error',
          error:
            isJsonObject(rpcError) && typeof rpcError['message'] === 'string'
              ? rpcError['message']
              : 'The server did not complete MCP initialization',
          responseTime: Date.now() - startTime,
        });
        return;
      }
      initialized = true;
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      const capabilities = initResult['capabilities'];
      let tools: string[] = [];
      if (isJsonObject(capabilities) && capabilities['tools'] !== undefined) {
        try {
          tools = await listMcpToolNames(
            (page) => request(page),
            MCP_DISCOVERY_MAX_RESPONSE_BYTES,
          );
        } catch (error) {
          finish({
            serverId,
            configId,
            success: false,
            message: 'MCP tools/list failed',
            error: error instanceof Error ? error.message : String(error),
            endpointReachable: true,
            responseTime: Date.now() - startTime,
          });
          return;
        }
      }
      finish({
        serverId,
        configId,
        success: true,
        message:
          tools.length > 0
            ? `Connected successfully, ${String(tools.length)} tools available`
            : 'Connected successfully',
        tools,
        responseTime: Date.now() - startTime,
      });
    };

    proc.stderr.on('data', (data: Buffer) => {
      stderr += data.toString('utf-8');
    });

    const failConnection = (error: Error, message: string): void => {
      if (!resolved) {
        resolved = true;
        clearTimeout(timeoutId);
        const responseTime = Date.now() - startTime;
        resolve({
          serverId,
          configId,
          success: false,
          message,
          error: error.message,
          ...afterInitialize(),
          responseTime,
        });
        proc.kill();
      }
      failPending(error);
    };
    proc.on('error', (error: Error) =>
      failConnection(error, 'Failed to start server'),
    );
    proc.stdin.on('error', (error: Error) =>
      failConnection(error, 'MCP server input pipe failed'),
    );

    proc.on('close', (code) => {
      failPending(new Error(`Server exited with code ${String(code)}`));
      if (!resolved) {
        resolved = true;
        clearTimeout(timeoutId);
        const responseTime = Date.now() - startTime;
        resolve({
          serverId,
          configId,
          success: false,
          message: initialized
            ? 'MCP tools/list failed'
            : code === 0
              ? 'Server exited before completing MCP initialization'
              : `Server exited with code ${String(code)}`,
          error: stderr || undefined,
          ...afterInitialize(),
          responseTime,
        });
      }
    });
    exchange().catch((error: unknown) => {
      failConnection(
        error instanceof Error ? error : new Error(String(error)),
        'MCP server input pipe failed',
      );
    });
  });
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

function broadcastMcpProxyStatus(
  getWindow: () => BrowserWindow | null,
  state: McpProxyState,
): void {
  void getWindow;
  sendToAllWindows(MCP_SERVER_CHANNELS.PROXY_STATUS, state);
}

function isValidProxyPort(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 65535
  );
}

function healthFromConnectionTest(
  result: McpServerTestConnectionResult,
): McpServerHealthCheckResult {
  const authFailure =
    result.message === 'Authentication failed' ||
    (result.message === 'MCP tools/list failed' &&
      (result.error?.startsWith('HTTP 401') === true ||
        result.error?.startsWith('HTTP 403') === true));
  return {
    serverId: result.serverId,
    ...(result.configId ? { configId: result.configId } : {}),
    status: result.success
      ? 'healthy'
      : authFailure
        ? 'needs_auth'
        : result.endpointReachable
          ? 'healthy'
          : 'unhealthy',
    message: result.message,
    responseTime: result.responseTime,
    checkedAt: new Date().toISOString(),
  };
}

/**
 * Validate and persist an MCP server (create or update), then refresh the
 * portal MCP projection. Extracted from the SAVE_SERVER IPC handler so the
 * portal `portal.mcp.set_config_enabled` adapter saves through the EXACT
 * same validation path the renderer uses — a browser-side toggle can never
 * bypass the definition/config/OAuth checks or skip the projection refresh.
 *
 * Throws plain `Error`s on validation failure (the IPC layer and the portal
 * adapter both translate them for their own transports).
 */
/**
 * Saves a device server. Every caller (IPC, Portal, catalog) shares the
 * per-server write queue, so a save never interleaves with a retirement.
 */
export async function saveMcpServer(
  server: SaveMcpServerRequest,
  sender: 'local' | 'controller' = 'local',
  isUpdate = Boolean(server.definition.id),
  /** The route's admission, checked again in the disk turn until the first file is published. */
  admitted?: () => void,
): Promise<McpServerFile> {
  const id = server.definition.id || randomUUID();
  if (!SAFE_ID_RE.test(id)) throw new Error(`Invalid MCP server id: ${id}`);
  // The writer replaces createdAt with the stored copy's date (CAN-5239).
  const definition = { ...server.definition, id };
  const saved = await configRepository.withServerMutation(id, async () => {
    // Kept stored secrets resolve against the server as stored now, inside
    // its lease, so a value kept here is the one this save replaces.
    const current = isUpdate
      ? (await configRepository.readServerForMutation(id))?.server
      : undefined;
    const sent = { definition, configs: server.configs };
    const resolved = resolveMcpServerInput(
      id,
      sender === 'controller' ? mergeControllerServerUrls(sent, current) : sent,
      current,
    );
    return writeMcpServer(
      {
        ...resolved,
        ...(server.accountConnectionId !== undefined
          ? { accountConnectionId: server.accountConnectionId }
          : {}),
        ...(server.accountRouting !== undefined
          ? { accountRouting: server.accountRouting }
          : {}),
      },
      undefined,
      { beforeFirstPublication: admitted },
    );
  });
  // Every harness it was installed for is checked against the saved
  // definition (CAN-6817). The save already succeeded, so a failure here is
  // only logged; the record keeps its last result.
  if (isUpdate)
    await resyncMcpServerHarnessInstalls(harnessInstallDeps, id).catch(
      (error: unknown) => {
        logMainProcessWarn(
          '[mcp-harness-installs]',
          `Could not update the install record: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    );
  return saved;
}

const destinationChanged = (): StoredSecretError =>
  new StoredSecretError(
    'stored_secret_destination_changed',
    'Re-enter saved secrets after changing where this server connects or what it runs.',
  );

function urlHostname(url: string | undefined): string | undefined {
  try {
    return url === undefined ? undefined : new URL(url).hostname;
  } catch {
    return undefined;
  }
}

/**
 * Resolves the kept header and token references a cloud move sends, against
 * the device server the request names in `secretSource`. A start sends them
 * only to a custom URL on that server's own origin. An update sends them only
 * to the connection the server is bound to, and must set that connection's
 * URL to the server's own origin in the same request: the cloud reports only
 * the upstream hostname, so a connection pointed at another port or host
 * first could otherwise collect them.
 */
async function resolveAccountRequestSecrets(
  raw: unknown,
  boundConnectionId?: string,
): Promise<unknown> {
  if (typeof raw !== 'object' || raw === null || !('secretSource' in raw))
    return raw;
  const source = raw.secretSource;
  const serverId =
    typeof source === 'object' && source !== null && 'serverId' in source
      ? source.serverId
      : undefined;
  validateId(serverId, 'MCP server id');
  const customUrl =
    'customUrl' in raw && typeof raw.customUrl === 'string'
      ? raw.customUrl
      : undefined;
  const upstreamHost =
    boundConnectionId === undefined
      ? undefined
      : (await getAccountMcpConnection(boundConnectionId)).upstreamHost;
  return configRepository.withServerMutation(serverId, async () => {
    const current = await configRepository.readServerForMutation(serverId);
    if (!current)
      throw new StoredSecretError(
        'stored_secret_unknown',
        'A saved secret changed or was removed. Reload and try again.',
      );
    const deviceUrl = current.server.definition.url;
    if (boundConnectionId !== undefined) {
      const entry = (await configRepository.readIndex()).servers.find(
        (candidate) => candidate.id === serverId,
      );
      if (
        entry?.accountConnectionId !== boundConnectionId ||
        upstreamHost === undefined ||
        upstreamHost !== urlHostname(deviceUrl)
      )
        throw destinationChanged();
    }
    return resolveAccountSecretInputs(raw, {
      server: current.server,
      destinationUrl: customUrl ?? '',
    });
  });
}

/**
 * Turns one device config on or off under the server lease. The daemon
 * decides the no-op from the state it reads in the same locked turn
 * (CAN-10242); the scope is checked first, again in the disk turn just
 * before the send, and after the reply. A failed check after the reply
 * cannot undo the toggle. For this computer's own window (`windowCall`) an
 * outage refuses and nothing runs in process, as save does (CAN-9913 7.11ap).
 */
export function setInstalledMcpConfigEnabled(
  serverId: string,
  configId: string,
  enabled: boolean,
  validateCurrent?: () => Promise<void>,
  options?: McpServerCallOptions,
): Promise<void> {
  if (!SAFE_ID_RE.test(serverId)) throw new Error('Invalid MCP server id.');
  return configRepository.withServerMutation(serverId, async () => {
    await validateCurrent?.();
    const { servedByDaemon } = await setMcpConfigEnabledInDaemon(
      serverId,
      configId,
      enabled,
      async (admitted) => {
        // W5 recovery may begin while the write waits for its disk turn.
        const current = await configRepository.readServerForMutation(serverId);
        if (!current) throw new McpConfigNotFoundError('server');
        const { server } = current;
        const target = server.configs.find((config) => config.id === configId);
        if (!target) throw new McpConfigNotFoundError('config');
        if (target.enabled === enabled) {
          await writeMcpServer(server, validateCurrent, {
            preserveStoredDefinitionTimestamps: true,
            indexOnly: true,
            beforeFirstPublication: admitted,
          });
          return false;
        }
        await validateCurrent?.();
        await writeMcpServer(
          {
            definition: server.definition,
            configs: server.configs.map((config) =>
              config.id === configId ? { ...config, enabled } : config,
            ),
          },
          validateCurrent,
          { beforeFirstPublication: admitted },
        );
        return true;
      },
      {
        windowCall: options?.windowCall === true,
        serializeDaemonCall: (fn) =>
          configRepository.withExternalDiskMutation(fn),
        ...(validateCurrent ? { beforeSend: validateCurrent } : {}),
      },
    );
    if (!servedByDaemon) return;
    await notifyConfigIndexChanged();
    await validateCurrent?.();
  });
}

/** How an installed item asks for a device MCP uninstall (CAN-10242). */
export type McpDeviceUninstallOptions = McpOrdinaryRemovalOptions &
  McpServerCallOptions;

/**
 * Takes the sign-ins of the definition a daemon uninstall deletes, under the
 * server lease before the send, as the in-process removal clears them before
 * its unlink: a delete whose reply is lost leaves none usable (CAN-10242).
 * `planned` is that definition, null when the plan found none. Unreadable or
 * another file refuses with nothing sent. A fresh uninstall whose planned
 * definition is gone takes its index row's config ids instead, as the
 * in-process removal does, and an index it can't read, or a config id the
 * removal never accepts, refuses with nothing taken or sent; its planned
 * delete then drops the leftover row. Any failed take
 * refuses with nothing sent and every take stored again, as the in-process
 * removal never unlinks after a failed clear.
 */
async function takeUninstallSignIns(
  serverId: string,
  planned: CatalogMcpServerLeafIdentity | null,
  resume: boolean,
  validateCurrent?: () => Promise<void>,
): Promise<readonly TakenMcpOAuthToken[]> {
  if (planned === null) return [];
  const read = await configRepository
    .readPlannedDefinitionConfigIds(serverId, planned)
    .catch((): McpDefinitionConfigIdsRead => ({ kind: 'unknown' }));
  if (read.kind === 'unknown')
    throw new McpOrdinaryRemovalError('preflight', 'none', 'state_changed');
  // A delete is sent only after every take succeeded, here and in process,
  // so a resume whose recorded definition is gone took its sign-ins in the
  // attempt that recorded the receipt: nothing is left to take.
  if (read.kind === 'absent' && resume) return [];
  const configIds =
    read.kind === 'configs'
      ? read.configIds
      : await configRepository
          .readIndexRowConfigIds(serverId)
          .catch((error: unknown) => {
            throw new McpOrdinaryRemovalError(
              'preflight',
              'none',
              error instanceof McpConfigStateError
                ? `index_${error.state}`
                : 'preflight_unavailable',
            );
          });
  // The daemon refuses such a row only after the takes, whose revoked handles
  // a restore never brings back; in process it refused before any clear.
  if (configIds.some((configId) => !/^[a-f0-9-]{1,256}$/.test(configId)))
    throw new McpOrdinaryRemovalError('preflight', 'none', 'identity_mismatch');
  let refused: { readonly error: unknown } | undefined;
  const check =
    validateCurrent &&
    (async (): Promise<void> => {
      try {
        await validateCurrent();
      } catch (error) {
        refused ??= { error };
        throw error;
      }
    });
  const settled = await Promise.allSettled(
    configIds.map((configId) => takeMcpOAuthToken(serverId, configId, check)),
  );
  const taken = settled.flatMap((entry) =>
    entry.status === 'fulfilled' ? [entry.value] : [],
  );
  if (taken.length === settled.length) return taken;
  await restoreUninstallSignIns(taken);
  if (refused) throw refused.error;
  throw new McpOrdinaryRemovalError('preflight', 'none', 'credentials_failed');
}

/**
 * Stores taken sign-ins again; one that can't be is the clear's unknown
 * failure. A restore that failed before its store turn ran never settled
 * its take, so it is discarded here, as the in-process removal does.
 */
async function restoreUninstallSignIns(
  taken: readonly TakenMcpOAuthToken[],
): Promise<void> {
  let restored: readonly PromiseSettledResult<void>[] = [];
  try {
    restored = await Promise.allSettled(
      taken.map((credential) => credential.restore()),
    );
  } finally {
    for (const [index, credential] of taken.entries())
      if (restored[index]?.status !== 'fulfilled') credential.discard();
  }
  if (restored.some((entry) => entry.status === 'rejected'))
    throw new McpOrdinaryRemovalError(
      'tokenClear',
      'unknown',
      'credentials_failed',
    );
}

/**
 * After a confirmed uninstall delete (CAN-10242): any id but a 32-hex one
 * also clears server-wide, as the window's delete does, then the removal
 * publishes. A failed clear reports the server removed with its sign-in not
 * cleared.
 */
async function finishDaemonUninstall(
  serverId: string,
  validateCurrent?: () => Promise<void>,
): Promise<void> {
  const cleared =
    PLUGIN_SIGN_IN_SERVER_ID_RE.test(serverId) ||
    (await clearMcpOAuthTokensForServer(serverId, validateCurrent).then(
      (): boolean => true,
      (): boolean => false,
    ));
  await publishMcpServerRemoved(serverId);
  if (!cleared)
    throw new McpOrdinaryRemovalError(
      'tokenClear',
      'unknown',
      'credentials_failed',
      true,
    );
}

/**
 * Ordinary removal on the daemon (CAN-10242). A v2 receipt resumes with the
 * identity it recorded; otherwise the daemon plans, main records the
 * recovery pointer, and the daemon deletes only the planned definition. The
 * scope is checked before each send and again in its disk turn
 * (`beforeSend`). Under the server lease, after the recovery record and
 * before the send, main takes the planned definition's sign-ins, or its
 * index row's once that definition is gone (`takeUninstallSignIns`), as the
 * in-process uninstall clears them before its unlink. A delete that changed
 * nothing (`removalChangedNothing`: never sent or served, a typed refusal
 * with no effects, a scope refusal) stores them again; any other outcome
 * keeps them cleared.
 */
async function removeDeviceServerOnDaemon(
  serverId: string,
  daemon: McpServerRemovalDaemon,
  local: McpServerRemovalLocalStep,
  options: McpDeviceUninstallOptions,
): Promise<void> {
  const validateCurrent = async (): Promise<void> => {
    await options.validateCurrent?.();
  };
  // A refused check only reads, so once the recovery record exists its
  // refusal changed nothing and the caller drops that record.
  const recheck = async (): Promise<void> => {
    try {
      await options.validateCurrent?.();
    } catch (error) {
      throw withNoEffects(error);
    }
  };
  let precondition: CatalogMcpServerDeletePrecondition;
  let planned: CatalogMcpServerLeafIdentity | null;
  const expectedSource = options.expectedSource;
  if (expectedSource !== undefined) {
    precondition = { source: expectedSource };
    planned = expectedSource;
  } else {
    await local(validateCurrent);
    const plan = await daemon.plan();
    await local(validateCurrent);
    const recordRecovery = options.recordRecovery;
    if (recordRecovery)
      await local(async () => {
        if (plan.source === null)
          throw new McpOrdinaryRemovalError(
            'preflight',
            'none',
            'state_changed',
          );
        try {
          await recordRecovery(plan.source);
        } catch {
          throw new McpOrdinaryRemovalError(
            'preflight',
            'none',
            'recovery_unavailable',
          );
        }
      });
    precondition = planPrecondition(plan.source);
    planned = plan.source;
  }
  await local(recheck);
  const taken = await local(() =>
    takeUninstallSignIns(
      serverId,
      planned,
      expectedSource !== undefined,
      options.validateCurrent && recheck,
    ),
  );
  try {
    await daemon.delete(precondition);
  } catch (error) {
    if (removalChangedNothing(error))
      await local(() => restoreUninstallSignIns(taken));
    else for (const credential of taken) credential.discard();
    throw error;
  }
  for (const credential of taken) credential.discard();
  await local(() => finishDaemonUninstall(serverId, options.validateCurrent));
}

/**
 * For this computer's own window (`windowCall`) an outage before the flow's
 * first send refuses and nothing runs in process (CAN-9913 7.11ap). A
 * receipt-backed resume (`expectedSource`) never runs in process, for any
 * caller: it refuses as the outage, so the caller keeps its receipt.
 */
export async function uninstallInstalledDeviceMcpServer(
  id: string,
  options: McpDeviceUninstallOptions = {},
): Promise<void> {
  if (!id || !SAFE_ID_RE.test(id))
    throw new Error(`Invalid MCP server id: ${id}`);
  // After a delete the daemon committed but never confirmed, main's own plan
  // finds no configs, would clear no sign-ins and let the receipt retire.
  const resume = options.expectedSource !== undefined;
  try {
    await configRepository.withServerMutation(id, () =>
      removeMcpServerInDaemon(
        id,
        (daemon, local) =>
          removeDeviceServerOnDaemon(id, daemon, local, options),
        (admitted) =>
          resume
            ? Promise.reject(daemonOutageError())
            : removalService().removeHeld(id, options, admitted),
        {
          windowCall: options.windowCall === true,
          serializeDaemonCall: (fn) =>
            configRepository.withExternalDiskMutation(fn),
          ...(options.validateCurrent
            ? { beforeSend: options.validateCurrent }
            : {}),
          ...(options.deleteScope && { deleteScope: options.deleteScope }),
        },
      ),
    );
  } catch (error) {
    if (!(error instanceof McpOrdinaryRemovalError)) throw error;
    throw recordedRemovalFailure(error);
  }
}

/** Re-checks ordinary removal under the per-server writer lease. */
export function confirmInstalledDeviceMcpServerAbsent(
  id: string,
): Promise<boolean> {
  if (!id || !SAFE_ID_RE.test(id))
    throw new Error(`Invalid MCP server id: ${id}`);
  return removalService().confirmAbsent(id);
}

/**
 * Removes only stale index state after the server file is confirmed absent.
 * On the daemon (CAN-10242) that is a delete that refuses a live definition;
 * false when one exists, with nothing changed. A window's outage refuses.
 */
export async function reconcileInstalledDeviceMcpServerAbsent(
  id: string,
  validateCurrent?: () => Promise<void>,
  options?: McpServerCallOptions &
    Pick<McpOrdinaryRemovalOptions, 'deleteScope'>,
): Promise<boolean> {
  if (!id || !SAFE_ID_RE.test(id))
    throw new Error(`Invalid MCP server id: ${id}`);
  const check = async (): Promise<void> => {
    await validateCurrent?.();
  };
  const { value } = await removeMcpServerInDaemon<boolean>(
    id,
    (daemon, local) =>
      configRepository.withServerMutation(id, async () => {
        await local(check);
        try {
          await daemon.delete({ absentOnly: true });
        } catch (error) {
          if (
            error instanceof McpOrdinaryRemovalError &&
            error.code === 'source_changed'
          )
            return false;
          throw error;
        }
        await local(async () => {
          await check();
          await publishMcpServerRemoved(id);
        });
        return true;
      }),
    (admitted) =>
      removalService().reconcileAbsent(id, validateCurrent, admitted),
    {
      windowCall: options?.windowCall === true,
      serializeDaemonCall: (fn) =>
        configRepository.withExternalDiskMutation(fn),
      ...(validateCurrent ? { beforeSend: validateCurrent } : {}),
      ...(options?.deleteScope && { deleteScope: options.deleteScope }),
    },
  );
  return value;
}

/** Resume one saved, already-authorized custody receipt under current scope. */
export function resumeInstalledDeviceMcpServerRemoval(
  serverId: string,
  recoveryId: string,
  validateCurrent?: () => Promise<void>,
): Promise<ForceMcpRemovalResult> {
  return forceMcpRemovalThroughCore(
    {
      serverId,
      mode: 'preserve-evidence',
      recoveryId,
    },
    validateCurrent,
  );
}

async function writeMcpServer(
  server: McpServerData &
    Pick<SaveMcpServerRequest, 'accountConnectionId' | 'accountRouting'>,
  validateCurrent?: () => Promise<void>,
  options: {
    preserveStoredDefinitionTimestamps?: boolean;
    indexOnly?: boolean;
    /** The route's W5 recovery admission, checked in the disk turn. */
    beforeFirstPublication?: () => void;
  } = {},
): Promise<McpServerFile> {
  if (
    server.accountConnectionId !== undefined &&
    !z.string().uuid().safeParse(server.accountConnectionId).success
  ) {
    throw new Error('Account connection id must be a UUID');
  }
  const now = new Date().toISOString();
  const resolvedDefinition: McpServerDefinitionData = {
    ...server.definition,
    id: server.definition.id || randomUUID(),
    // Replaced with the stored copy's date under the server lease below.
    createdAt: now,
    updatedAt: now,
  };

  resolvedDefinition.curated = normalizeCuratedMetadata(resolvedDefinition);
  const requestedHttpAuthHandler = normalizeHttpAuthHandler(
    server.definition.httpAuthHandler,
  );
  const persistedProviderRequirement =
    resolvedDefinition.curated?.requiresProviderAuth;
  let curatedRequiresProvider = persistedProviderRequirement === true;
  if (
    resolvedDefinition.curated &&
    persistedProviderRequirement === undefined
  ) {
    const catalog = await listCuratedMcpServers();
    const catalogEntry = catalog.servers.find(
      (entry) => entry.key === resolvedDefinition.curated?.key,
    );
    if (catalogEntry) {
      curatedRequiresProvider = Boolean(
        catalogEntry.requiredConfigFields?.some(
          (field) => field.kind === 'oauth-client-secret',
        ),
      );
      resolvedDefinition.curated.requiresProviderAuth = curatedRequiresProvider;
    }
  }
  if (
    curatedRequiresProvider &&
    requestedHttpAuthHandler !== 'provider' &&
    requestedHttpAuthHandler !== 'account'
  ) {
    throw new Error('This curated MCP server requires provider-managed OAuth.');
  }
  const preferences = await readPreferencesFile();
  const serverFile = await configRepository.save(
    resolvedDefinition.id,
    (index, stored) => {
      // CAN-5239: a stored copy keeps its date, even an empty legacy one; a
      // caller's date never backdates it. Only a fresh copy is dated now.
      resolvedDefinition.createdAt = stored ? stored.definition.createdAt : now;
      if (stored && options.preserveStoredDefinitionTimestamps)
        resolvedDefinition.updatedAt = stored.definition.updatedAt;
      const isCreate = !index.servers.some(
        (entry) => entry.id === resolvedDefinition.id,
      );
      const httpAuthHandler =
        requestedHttpAuthHandler ??
        (isCreate && resolvedDefinition.curated ? 'canopy' : undefined);
      if (resolvedDefinition.type !== 'http' && httpAuthHandler !== undefined) {
        throw new Error(
          'HTTP auth handler is only supported for HTTP servers.',
        );
      }
      resolvedDefinition.httpAuthHandler = httpAuthHandler;

      if (!SAFE_ID_RE.test(resolvedDefinition.id)) {
        throw new Error(`Invalid MCP server id: ${resolvedDefinition.id}`);
      }
      if (!resolvedDefinition.name || !resolvedDefinition.name.trim()) {
        throw new Error('Server name is required');
      }
      if (!resolvedDefinition.type) {
        throw new Error('Server type is required');
      }

      // Validate configs
      if (!Array.isArray(server.configs)) {
        throw new Error('Invalid server: configs must be an array');
      }
      for (const c of server.configs) {
        if (!c.id || !c.name) {
          throw new Error('Each config must have an id and name');
        }
      }
      if (resolvedDefinition.type === 'command') {
        validateCommandDefinition(resolvedDefinition, server.configs);
      } else if (resolvedDefinition.type === 'http') {
        validateHttpDefinition(resolvedDefinition);
      }
      validateOAuthDefinition(resolvedDefinition);

      const resolvedServer: McpServerData = {
        definition: resolvedDefinition,
        configs: server.configs,
      };

      // Update index
      const existing = index.servers.findIndex(
        (s) => s.id === resolvedDefinition.id,
      );
      const previousEntry =
        server.accountRouting === 'clear' ? undefined : index.servers[existing];
      const effectiveHttpAuthHandler = getMcpHttpAuthDefault(
        resolvedDefinition,
        previousEntry,
        preferences.mcpHttpAuthDefaultHandler ?? DEFAULT_MCP_HTTP_AUTH_HANDLER,
      );
      const accountConnectionId =
        server.accountConnectionId ?? previousEntry?.accountConnectionId;
      const entry: McpServerIndexEntry = {
        ...(previousEntry
          ? {
              scope: previousEntry.scope,
              authHandler: previousEntry.authHandler,
              accountConnectionId: previousEntry.accountConnectionId,
            }
          : {}),
        ...toIndexEntry(resolvedServer, effectiveHttpAuthHandler),
        ...(resolvedDefinition.type === 'http' &&
        effectiveHttpAuthHandler === 'account' &&
        accountConnectionId !== undefined
          ? { accountConnectionId }
          : {}),
      };
      return { server: resolvedServer, entry };
    },
    validateCurrent,
    {
      indexOnly: options.indexOnly,
      beforeFirstPublication: options.beforeFirstPublication,
    },
  );
  await notifyConfigIndexChanged();

  return serverFile;
}

/** Existing connection-test use case shared by IPC and Portal compatibility adapters. */
export async function testMcpServerConnection(
  serverId: string,
  configId?: string,
  inspectProbe?: (definition: McpServerDefinitionData) => void,
): Promise<McpServerTestConnectionResult> {
  if (!serverId || !SAFE_ID_RE.test(serverId)) {
    throw new Error(`Invalid MCP server id: ${serverId}`);
  }
  if (configId && !SAFE_ID_RE.test(configId)) {
    throw new Error(`Invalid MCP server config id: ${configId}`);
  }

  const startTime = Date.now();
  const resolved = await resolveDefinitionForTest(serverId, configId);
  const { definition: def, baseDefinition, config, envVars } = resolved;

  let result: McpServerTestConnectionResult;
  let healthGeneration: number;
  if (def.type === 'http') {
    const handler = await resolveStandaloneHttpHandler(baseDefinition);
    // CAN-10372: the daemon probes account servers through the Cloud MCP
    // proxy; main never does, and never probes their raw upstream instead.
    if (handler === 'account')
      throw accountProbeReroutedRefusal(
        'core.catalog.mcpServer.connection.test',
      );
    // Probe the underlying endpoint directly (never the Canopy proxy),
    // attaching the stored Canopy-managed OAuth token when applicable.
    const probeDefinition =
      handler === 'canopy' && config
        ? await withStoredOAuthAuthorization(def, config)
        : def;
    healthGeneration = getMcpServerHealthGeneration(serverId);
    const run = (
      probe: McpServerDefinitionData,
    ): ReturnType<typeof testHttpConnection> => {
      // In-process consumers can redact against the exact attached credentials,
      // including vault tokens, without adding them to any result or DTO.
      inspectProbe?.(probe);
      return testHttpConnection(
        serverId,
        config?.id ?? configId,
        probe,
        startTime,
      );
    };
    result = await run(probeDefinition);
  } else {
    healthGeneration = getMcpServerHealthGeneration(serverId);
    result = await testCommandConnection(
      serverId,
      configId,
      def,
      startTime,
      envVars,
    );
  }
  if (
    recordMcpServerHealth(healthFromConnectionTest(result), healthGeneration)
  ) {
    notifyDesktopInventoryChanged(['mcp_servers']);
  }
  await writeConnectionTestTools(serverId, result, resolved);
  return result;
}

/**
 * Caches a passing connection test's tools in main's tools cache, under the
 * config the test was resolved for. Main is the only writer of an account
 * server's entry, including for a test the daemon ran (CAN-10372).
 */
async function writeConnectionTestTools(
  serverId: string,
  result: McpServerTestConnectionResult,
  { baseDefinition, config }: ResolvedTestDefinition,
  /**
   * Present for a daemon-served account test: the account connection the
   * daemon probed and its settings revision, or null when its reply lacks
   * either.
   */
  probedAccountConnection?: {
    readonly id: string;
    readonly revision: string;
  } | null,
): Promise<void> {
  // A daemon that resolved another config than main's routing read probed
  // that one: its tools are never filed under this config.
  if (
    !result.success ||
    !result.tools ||
    !config ||
    (result.configId !== undefined && result.configId !== config.id)
  )
    return;
  try {
    const source = await mcpToolsSource(
      baseDefinition,
      config,
      await getMcpOAuthTokenRevision(serverId, config.id),
    );
    // The daemon resolves the connection from its own fresh list: tools of
    // another connection, or of this one at other settings (routeId,
    // enabledTools, enabled), are never filed under this fingerprint.
    if (
      probedAccountConnection !== undefined &&
      (probedAccountConnection === null ||
        source.accountConnectionId !== probedAccountConnection.id ||
        source.accountConnectionRevision !== probedAccountConnection.revision)
    )
      return;
    await writeMcpToolsCacheEntry(serverId, config.id, {
      tools: result.tools,
      discoveredAt: new Date().toISOString(),
      sourceFingerprint: source.fingerprint,
    });
  } catch {
    // Cache population is opportunistic and must not fail a valid probe.
  }
}

async function verifyDeviceTools(
  definition: McpServerDefinitionData,
  config: McpServerConfigData,
  scopeIsCurrent: () => boolean,
  signal: AbortSignal,
): Promise<VerifyMcpOAuthConnectionResult> {
  const serverId = definition.id;
  const configId = config.id;
  const configurationRevision = deviceConfigurationRevision(definition, config);
  let observedCredentialRevision: string | undefined;
  let rejectedOAuthTokenRevision: string | undefined;
  let expiresAtMs: number | undefined;
  try {
    const source = await mcpToolsSourceFingerprint(
      definition,
      config,
      undefined,
      { lookup: await readMcpAccountIndexLookup(serverId, { signal }) },
    );
    if (
      (await resolveStandaloneHttpHandler(definition, { signal })) !== 'canopy'
    )
      return { status: 'failed' };
    const before = await getMcpOAuthCredentialRevision(serverId, configId);
    if (!scopeIsCurrent()) return { status: 'failed' };
    const configured = mergeConfigIntoDefinition(definition, config);
    let probe: McpServerDefinitionData;
    try {
      probe = await withStoredOAuthAuthorization(
        configured,
        config,
        (revision, hasBearer, expiresAt) => {
          observedCredentialRevision = revision;
          rejectedOAuthTokenRevision = hasBearer ? revision : undefined;
          if (hasBearer && expiresAt !== undefined) {
            const expiration = Date.parse(expiresAt);
            if (Number.isFinite(expiration)) expiresAtMs = expiration;
          }
        },
        signal,
        { preserveMismatchedBinding: true },
      );
    } catch (error) {
      // A refresh that fails transiently or is backing off has not revoked the
      // grant. Explicit Connect may replace it through browser sign-in fenced to
      // that grant, which stays stored until consent succeeds. Nothing is
      // published, so passive health keeps its last verdict.
      if (error instanceof McpOAuthRefreshUnavailable && scopeIsCurrent())
        return {
          status: 'needs_auth',
          configurationRevision,
          rejectedOAuthTokenRevision: error.revision,
        };
      throw error;
    }
    const generation = getMcpServerHealthGeneration(serverId);
    if (!scopeIsCurrent()) return { status: 'failed' };
    let result: VerifyMcpOAuthConnectionResult;
    try {
      result = {
        status: 'ready',
        configurationRevision,
        tools: await discoverHttpTools(probe, signal),
        usedAuthorization: Object.entries(probe.headers ?? {}).some(
          ([name, value]) =>
            /^(?:authorization|(?:x-)?api-key)$/i.test(name) &&
            value.trim() !== '',
        ),
        expiresAtMs,
      };
    } catch (error) {
      result =
        error instanceof McpToolDiscoveryError &&
        (error.statusCode === 401 || error.statusCode === 403)
          ? {
              status: 'needs_auth',
              configurationRevision,
              rejectedOAuthTokenRevision,
            }
          : { status: 'failed' };
    }
    if (!scopeIsCurrent()) return { status: 'failed' };
    const credential = observedCredentialRevision ?? before;
    const fingerprint = await mcpToolsSourceFingerprint(
      definition,
      config,
      credential,
      { lookup: await readMcpAccountIndexLookup(serverId, { signal }) },
    );
    const canPublish = (): boolean =>
      scopeIsCurrent() &&
      generation === getMcpServerHealthGeneration(serverId) &&
      (result.status !== 'ready' ||
        expiresAtMs === undefined ||
        Date.now() < expiresAtMs);
    const current = async (): Promise<boolean> => {
      const { server } = await readServer(serverId);
      const selected = server.configs.find((entry) => entry.id === configId);
      return (
        selected?.enabled === true &&
        deviceConfigurationRevision(server.definition, selected) ===
          configurationRevision &&
        (await resolveStandaloneHttpHandler(server.definition, { signal })) ===
          'canopy' &&
        (await mcpToolsSourceFingerprint(
          server.definition,
          selected,
          undefined,
          {
            lookup: await readMcpAccountIndexLookup(server.definition.id, {
              signal,
            }),
          },
        )) === source &&
        (await getMcpOAuthCredentialRevision(serverId, configId)) ===
          credential &&
        canPublish()
      );
    };
    if (!(await current())) return { status: 'failed' };
    const checkedAt = new Date().toISOString();
    if (result.status === 'ready') {
      await writeMcpToolsCacheEntry(
        serverId,
        configId,
        {
          tools: result.tools,
          sourceFingerprint: fingerprint,
          discoveredAt: checkedAt,
        },
        current,
        canPublish,
      ).catch(() => undefined);
      if (!(await current())) return { status: 'failed' };
    }
    if (!canPublish()) return { status: 'failed' };
    if (
      recordMcpServerHealth(
        {
          serverId,
          configId,
          checkedAt,
          message:
            result.status === 'ready'
              ? 'Server is responding'
              : result.status === 'needs_auth'
                ? 'Sign-in is required'
                : 'Tool discovery failed',
          status:
            result.status === 'ready'
              ? 'healthy'
              : result.status === 'needs_auth'
                ? 'needs_auth'
                : 'unhealthy',
        },
        generation,
      )
    )
      notifyDesktopInventoryChanged(['mcp_servers']);
    return result;
  } catch {
    return { status: 'failed' };
  }
}

export function registerMcpServerHandlers(
  getWindow: () => BrowserWindow | null,
): void {
  // Each account list the cloud sends gives this computer's projects their
  // "All projects" accounts (CAN-7661).
  startMcpScopeAccountFills();
  const attempts = new McpOAuthAttempts((flowId) =>
    getMcpOAuthCoordinator().cancel(flowId),
  );
  const verifications = new McpVerificationAttempts();
  const documentIds = new WeakMap<WebContents, number>();
  let nextDocumentId = 0;
  const deviceDocumentId = (event: IpcMainInvokeEvent): number => {
    const { sender, senderFrame } = event;
    if (
      sender.isDestroyed() ||
      !senderFrame ||
      senderFrame !== sender.mainFrame
    )
      throw new Error('Sign-in was canceled.');
    const existing = documentIds.get(sender);
    if (existing !== undefined) return existing;
    const retire = (): void => {
      const id = documentIds.get(sender);
      documentIds.delete(sender);
      if (id !== undefined) {
        verifications.cancelOwner(id);
        attempts.cancelOwner(id);
      }
    };
    const advance = (): number => {
      retire();
      const id = ++nextDocumentId;
      documentIds.set(sender, id);
      return id;
    };
    // WebContents survives reload; did-navigate excludes in-page navigation.
    sender.on('did-navigate', advance);
    sender.on('render-process-gone', advance);
    sender.once('destroyed', retire);
    return advance();
  };
  let accountGeneration = 0;
  let observedIdentity = peekCanopyCloudAccountIdentity();
  const observeIdentity = (identity: typeof observedIdentity): void => {
    if (observedIdentity !== undefined && observedIdentity !== identity)
      accountGeneration++;
    observedIdentity = identity;
  };
  const captureHarnessSaveScope = ():
    | {
        identity: string | null;
        receipt: (file: McpServerFile) => string | undefined;
        isCurrent: () => boolean;
      }
    | undefined => {
    const identity = peekCanopyCloudAccountIdentity();
    if (identity === undefined || identity === false) return undefined;
    observeIdentity(identity);
    const generation = accountGeneration;
    return {
      identity,
      receipt: (file: McpServerFile): string | undefined =>
        harnessSaveReceipt(file, identity, generation),
      isCurrent: (): boolean =>
        generation === accountGeneration &&
        peekCanopyCloudAccountIdentity() === identity,
    };
  };
  const deviceScope = async (
    event: IpcMainInvokeEvent,
    expectedAccountId: string | null,
  ): Promise<() => boolean> => {
    assertLocalOAuthCaller(event);
    if (
      peekCanopyCloudAccountIdentity() === undefined &&
      !isConclusiveAccountRead(await loadCanopyCloudAccountPublicState())
    )
      throw new Error('The account is unavailable.');
    const identity = peekCanopyCloudAccountIdentity();
    if (identity === undefined || (identity || null) !== expectedAccountId)
      throw new Error('The account changed. Reopen this connection.');
    observeIdentity(identity);
    const generation = accountGeneration;
    const isCurrent = (): boolean =>
      generation === accountGeneration &&
      !event.sender.isDestroyed() &&
      peekCanopyCloudAccountIdentity() === identity;
    if (!isCurrent())
      throw new Error('The account changed. Reopen this connection.');
    return isCurrent;
  };
  setMcpOAuthTokensChangedListener((serverIds): void => {
    clearMcpServerAuthHealthCache(serverIds);
    sendToAllWindows(MCP_SERVER_CHANNELS.AUTH_CHANGED);
  });
  // OAuth settles asynchronously in the callback server, long after the
  // start-login IPC returns.
  setMcpOAuthSettledListener((event): void => {
    if (event.success && event.serverId && event.configId) {
      const serverId = event.serverId;
      const configId = event.configId;
      void refreshCodexSessionsAfterMcpOAuth({ serverId, configId });
      // Re-drive any turn this server stopped (CAN-1814 PR 6). Driven from
      // here rather than from the renderer card so the resume still happens
      // when the user navigates away during the browser leg, and so the
      // auto-resume safety gate lives next to the state that decides it.
      void resumeChatsAfterMcpOAuthSuccess({
        serverId,
        configId,
        getWindow,
      })
        .then((statuses): void => {
          // The statuses used to be dropped on the floor, so a resume that
          // never fired was indistinguishable from one that was never attempted
          // (CAN-1814 review). Each outcome also lands as an
          // `auth_resume_outcome` session diagnostic.
          const failed = statuses.filter(
            (status) => status === 'dispatch-failed' || status === 'chat-busy',
          );
          if (failed.length === 0) return;
          logMainProcessWarn(
            `Some chats did not resume after MCP OAuth success for ${serverId}:${configId}`,
            failed,
          );
        })
        .catch((error: unknown) => {
          logMainProcessError(
            'Resuming chats after MCP OAuth success failed',
            error,
          );
        });
    }
  });
  const proxy = getMcpHttpProxyService();
  proxy.setWindowAccessor(getWindow);
  void readPreferencesFile()
    .then((prefs): void => {
      void proxy.refreshPreferredPortStatus(prefs.mcpProxyPort);
    })
    .catch((): void => {
      // Preferences load failures are non-fatal here — defaults already applied.
    });
  proxy.setBroadcastHandlers({
    status: (state: McpProxyState): void =>
      broadcastMcpProxyStatus(getWindow, state),
  });

  registerIpcHandler(
    MCP_SERVER_CHANNELS.GET_PROXY_STATE,
    (): Promise<McpProxyState> => getProxyStateThroughCore(),
  );

  registerIpcHandler(
    MCP_SERVER_CHANNELS.APPLY_PROXY_PORT,
    async (_event, port: unknown): Promise<McpProxyState> => {
      if (!isValidProxyPort(port)) {
        throw new Error('Port must be an integer between 1 and 65535.');
      }
      return applyProxyPortThroughCore(port);
    },
  );

  const accountResult = async <T>(
    operation: () => Promise<T>,
  ): Promise<T | AccountMcpConnectionFailure> => {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof AccountMcpConnectionError)
        return {
          error: {
            code: error.code,
            ...(error.header ? { header: error.header } : {}),
            ...(error.details.clientSetup
              ? { clientSetup: error.details.clientSetup }
              : {}),
            ...(error.details.serverCode
              ? { serverCode: error.details.serverCode }
              : {}),
            ...(error.details.desktopSignIn !== undefined
              ? { desktopSignIn: error.details.desktopSignIn }
              : {}),
          },
        };
      throw error;
    }
  };
  const accountChanged = (): void => {
    accountMcpConnectionsChanged();
    sendToAllWindows(MCP_SERVER_CHANNELS.AUTH_CHANGED);
    void import('../installed-items/installed-item-events')
      .then(({ notifyInstalledItemsChanged }) => notifyInstalledItemsChanged())
      .catch((error: unknown) =>
        logMainProcessError('Installed MCP state notification failed', error),
      );
  };
  subscribeCanopyCloudAccountChanges((entry) => {
    observeIdentity(entry ? (entry.account?.id ?? false) : null);
    accountChanged();
  });
  const installedMcpChanged = (): void => {
    void import('../installed-items/installed-item-events')
      .then(({ notifyInstalledItemsChanged }) => notifyInstalledItemsChanged())
      .catch((error: unknown) =>
        logMainProcessError('Installed MCP state notification failed', error),
      );
  };
  const assertAccountEnabled = (): void => {
    if (!accountMcpConnectionsAvailable())
      throw new Error('Account MCP connections are unavailable.');
  };
  // Account rows are addressed by server key (`github`, `custom:<uuid>`);
  // legacy `account:<connectionId>` ids still resolve. A device server with
  // the same id wins, matching plugin resolution.
  const accountConnectionForTools = async (
    serverId: string,
    configId: string | undefined,
  ): Promise<AccountMcpConnection | undefined> => {
    const legacyId = legacyAccountMcpConnectionId(serverId);
    const custom = isCustomAccountMcpServerKey(serverId);
    if (legacyId !== undefined || custom) assertAccountEnabled();
    else if (!accountMcpConnectionsAvailable()) return undefined;
    if (legacyId !== undefined) {
      validateId(legacyId, 'MCP account connection id');
      const connection = await getAccountMcpConnection(legacyId);
      if (configId && configId !== connection.configId)
        throw new Error('Account MCP config does not match.');
      return connection;
    }
    if (!custom) {
      try {
        await readServer(serverId);
        return undefined;
      } catch {
        // Not a device server; look for the account row below.
      }
    }
    const connections = await listAccountMcpConnections();
    const connection = configId
      ? accountMcpConnectionForRef({ serverId, configId }, connections)
      : findAccountMcpRow(mergeAccountMcpInventory([], connections), serverId)
          ?.accountConnection;
    if (!connection && custom)
      throw new Error('Account MCP connection is unavailable.');
    return connection;
  };
  const startSchema = z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('curated'),
      serverKey: z.string().min(1).max(256),
      endpointUrl: z
        .string()
        .url()
        .max(4096)
        .refine((url): boolean => new URL(url).protocol === 'https:')
        .optional(),
    }),
    z.object({
      kind: z.literal('custom'),
      customUrl: z
        .string()
        .url()
        .max(4096)
        .refine(
          (url): boolean => new URL(url).protocol === 'https:',
          'Use an HTTPS URL.',
        ),
      displayName: z.string().trim().min(1).max(120).optional(),
    }),
  ]);
  registerIpcHandler(
    MCP_SERVER_CHANNELS.START_ACCOUNT,
    async (
      _event,
      raw: unknown,
    ): Promise<
      StartAccountMcpConnectionResponse | AccountMcpConnectionFailure
    > => {
      assertAccountEnabled();
      const input = z
        .object({
          serverKey: z.string().optional(),
          customUrl: z.string().optional(),
          displayName: z.string().optional(),
          headers: z.unknown().optional(),
          endpointUrl: z.string().optional(),
          configId: z.string().regex(/^[a-zA-Z0-9._-]{1,128}$/),
          bearerToken: z.string().min(1).max(16384).optional(),
          oauthClient: z
            .object({
              clientId: z.string().trim().min(1).max(4096),
              clientSecret: z.string().min(1).max(16384).optional(),
            })
            .strict()
            .optional(),
          expectedAccountId: z.string().trim().min(1).max(256).optional(),
          browser: z.literal('embedded').optional(),
          // The name of an account the person adds (CAN-6226).
          label: z
            .string()
            .trim()
            .min(1)
            .max(ACCOUNT_MCP_LABEL_MAX_LENGTH)
            .optional(),
        })
        .strict()
        .refine((value): boolean => !(value.bearerToken && value.oauthClient))
        .parse(await resolveAccountRequestSecrets(raw));
      if (Boolean(input.serverKey) === Boolean(input.customUrl))
        throw new Error('Choose a server key or a custom URL.');
      if (input.endpointUrl !== undefined && !input.serverKey)
        throw new Error('Choose a curated server for an endpoint selection.');
      if (input.displayName !== undefined && !input.customUrl)
        throw new Error('Only a custom server takes a display name.');
      if (input.headers !== undefined && !input.customUrl)
        throw new Error('Only a custom server takes headers.');
      const headers =
        input.headers === undefined
          ? undefined
          : parseMcpExtraHeaders(input.headers);
      if (headers === null) throw new Error('Check the server headers.');
      const target = startSchema.parse(
        input.serverKey
          ? {
              kind: 'curated',
              serverKey: input.serverKey,
              endpointUrl: input.endpointUrl,
            }
          : {
              kind: 'custom',
              customUrl: input.customUrl,
              displayName: input.displayName,
            },
      );
      // Another account of a connector signs in on a clean pane, so the
      // provider asks who to sign in as instead of reusing the last account
      // (CAN-6226).
      if (
        input.browser === 'embedded' &&
        isAccountMcpInstanceConfigId(input.configId)
      ) {
        const { clearMcpOAuthBrowserSession } =
          await import('../browser/mcp-oauth-session');
        await clearMcpOAuthBrowserSession();
      }
      const result = await accountResult(
        (): Promise<StartAccountMcpConnectionResponse> =>
          startAccountMcpConnection({
            ...(target.kind === 'curated'
              ? {
                  serverKey: target.serverKey,
                  ...(target.endpointUrl
                    ? { endpointUrl: target.endpointUrl }
                    : {}),
                }
              : {
                  customUrl: target.customUrl,
                  ...(target.displayName
                    ? { displayName: target.displayName }
                    : {}),
                  ...(headers && Object.keys(headers).length > 0
                    ? { headers }
                    : {}),
                }),
            configId: input.configId,
            ...(input.label ? { label: input.label } : {}),
            ...(input.browser ? { browser: input.browser } : {}),
            ...(input.bearerToken ? { bearerToken: input.bearerToken } : {}),
            ...(input.oauthClient ? { oauthClient: input.oauthClient } : {}),
            ...(input.expectedAccountId
              ? { expectedAccountId: input.expectedAccountId }
              : {}),
          }),
      );
      accountChanged();
      return result;
    },
  );
  registerIpcHandler(
    MCP_SERVER_CHANNELS.GET_ACCOUNT,
    async (event, id: unknown): Promise<AccountMcpConnection> => {
      assertAccountEnabled();
      validateId(id, 'MCP account connection id');
      return getAccountMcpConnectionOnRoute(
        id,
        accountWindowSenderId(event),
        () => getAccountMcpConnection(id),
      );
    },
  );
  registerIpcHandler(
    MCP_SERVER_CHANNELS.UPDATE_ACCOUNT,
    async (
      _event,
      id: unknown,
      raw: unknown,
    ): Promise<AccountMcpConnection | AccountMcpConnectionFailure> => {
      assertAccountEnabled();
      validateId(id, 'MCP account connection id');
      const input = updateAccountSchema.parse(
        await resolveAccountRequestSecrets(raw, id),
      );
      const headers =
        input.headers === undefined
          ? undefined
          : parseMcpExtraHeaders(input.headers);
      if (headers === null) throw new Error('Check the server headers.');
      const result = await accountResult(
        (): Promise<AccountMcpConnection> =>
          updateAccountMcpConnection(id, {
            ...(input.displayName !== undefined
              ? { displayName: input.displayName }
              : {}),
            ...(input.customUrl !== undefined
              ? { customUrl: input.customUrl }
              : {}),
            ...(headers !== undefined ? { headers } : {}),
            ...(input.bearerToken !== undefined
              ? { bearerToken: input.bearerToken }
              : {}),
            ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
            ...(input.label !== undefined ? { label: input.label } : {}),
            ...(input.isDefault ? { isDefault: true } : {}),
            ...(input.expectedAccountId !== undefined
              ? { expectedAccountId: input.expectedAccountId }
              : {}),
          }),
      );
      accountChanged();
      return result;
    },
  );
  registerIpcHandler(
    MCP_SERVER_CHANNELS.REMOVE_ACCOUNT,
    async (
      event,
      id: unknown,
      options: unknown,
    ): Promise<RemoveAccountMcpConnectionResponse> => {
      assertAccountEnabled();
      validateId(id, 'MCP account connection id');
      const parsed =
        z
          .object({ unlessConnected: z.boolean().optional() })
          .strict()
          .optional()
          .parse(options) ?? {};
      try {
        return await removeAccountMcpConnectionOnRoute(
          id,
          parsed,
          accountWindowSenderId(event),
          () => removeAccountMcpConnection(id, parsed),
        );
      } finally {
        // An interrupted daemon removal may have completed: drop local
        // account caches and bindings either way (CAN-9911 S12).
        accountChanged();
      }
    },
  );
  registerIpcHandler(
    MCP_SERVER_CHANNELS.REWRITE_REFS,
    async (_event, raw: unknown): Promise<RewriteMcpServerRefsResponse> => {
      return unwrapMcpRefRewriteOutcome(await rewriteMcpServerRefsOutcome(raw));
    },
  );
  registerIpcHandler(
    MCP_SERVER_CHANNELS.DISCONNECT_ACCOUNT,
    async (event, id: unknown): Promise<void> => {
      assertAccountEnabled();
      validateId(id, 'MCP account connection id');
      try {
        await disconnectAccountMcpConnectionOnRoute(
          id,
          accountWindowSenderId(event),
          () => disconnectAccountMcpConnection(id),
        );
      } finally {
        // An interrupted daemon disconnect may have completed: drop local
        // account caches and bindings either way (CAN-9911 S12).
        accountChanged();
      }
    },
  );
  registerIpcHandler(
    MCP_SERVER_CHANNELS.SET_ACCOUNT_TOOLS,
    async (
      event,
      id: unknown,
      tools: unknown,
    ): Promise<AccountMcpConnection> => {
      assertAccountEnabled();
      validateId(id, 'MCP account connection id');
      const parsed = z
        .array(z.string().min(1).max(256))
        .max(1000)
        .nullable()
        .parse(tools);
      try {
        return await setAccountMcpConnectionToolsOnRoute(
          id,
          parsed,
          accountWindowSenderId(event),
          () => setAccountMcpConnectionTools(id, parsed),
        );
      } finally {
        // An interrupted daemon tools.set may have applied: refresh local
        // account state either way (CAN-9911 S12).
        accountChanged();
      }
    },
  );
  registerIpcHandler(
    MCP_SERVER_CHANNELS.LIST_ACCOUNT_UPSTREAM_TOOLS,
    async (event, id: unknown): Promise<AccountMcpUpstreamTool[]> => {
      assertAccountEnabled();
      validateId(id, 'MCP account connection id');
      return listAccountMcpUpstreamToolsOnRoute(
        id,
        accountWindowSenderId(event),
        () => listAccountMcpUpstreamTools(id),
      );
    },
  );
  // The Projects editor's "All projects" on this computer (CAN-8553).
  const { claimId: scopeUuid, scopeKey: scopeKeySchema } =
    McpScopeFillSchema.shape;
  const scopeServerKey = z.string().min(1).max(256);
  // Every project on this computer, of any scope.
  const scopeProjectIds = z.array(z.string().min(1).max(256)).max(20_000);
  registerIpcHandler(
    MCP_SERVER_CHANNELS.READ_SCOPE_PROJECTS,
    async (_event, request: unknown): Promise<McpScopeProjectsRead | null> => {
      assertAccountEnabled();
      const parsed = z
        .strictObject({
          serverKey: scopeServerKey,
          scopeKey: scopeKeySchema,
          projectIds: scopeProjectIds,
          fresh: z.boolean().optional(),
          releaseHold: scopeUuid.optional(),
        })
        .parse(request);
      parsed.projectIds.forEach((id) => validateId(id, 'projectId'));
      return readMcpScopeProjects(parsed);
    },
  );
  registerIpcHandler(
    MCP_SERVER_CHANNELS.EXCLUDE_SCOPE_CLAIM_PROJECTS,
    async (_event, request: unknown): Promise<void> => {
      assertAccountEnabled();
      const parsed = z
        .strictObject({
          accountId: z.string().min(1).max(256),
          scopeKey: scopeKeySchema,
          serverKey: scopeServerKey,
          claimId: scopeUuid,
          expectedClaimId: scopeUuid.nullable(),
          projects: z
            .array(
              z.strictObject({
                projectId: z.string().min(1).max(256),
                storedFill: z.unknown(),
              }),
            )
            .max(MCP_SCOPE_CLAIM_EXCLUSIONS_MAX),
        })
        .parse(request);
      parsed.projects.forEach(({ projectId }) =>
        validateId(projectId, 'projectId'),
      );
      await excludeMcpScopeClaimProjects(parsed);
    },
  );
  registerIpcHandler(
    MCP_SERVER_CHANNELS.AWAIT_ACCOUNT,
    async (
      _event,
      id: unknown,
      options: unknown,
    ): Promise<AccountMcpConnection | AccountMcpConnectionFailure> => {
      assertAccountEnabled();
      validateId(id, 'MCP account connection id');
      const result = await accountResult(
        (): Promise<AccountMcpConnection> =>
          awaitAccountMcpConnectionOnRoute(
            id,
            z
              .object({
                timeoutMs: z.number().int().min(1).max(600_000).optional(),
              })
              .strict()
              .optional()
              .parse(options),
          ),
      );
      accountChanged();
      return result;
    },
  );

  // Account rows are ephemeral; CRUD writers always read the device-only index.
  registerIpcHandler(
    MCP_SERVER_CHANNELS.LOAD_INDEX,
    // Records join device rows before account inventory nests matching
    // device copies under their account rows, so those copies keep them.
    async (event): Promise<McpServersIndexFile> => {
      const device = await loadDeviceMcpServerIndex(isLocalWindowCall(event));
      return withAccountMcpInventory(
        withMcpHarnessInstalls(
          device,
          await harnessInstallRecords
            .list()
            .catch((): Record<string, never> => ({})),
        ),
      );
    },
  );

  // One Add for every harness (CAN-6815). The renderer calls these only
  // while the `customize-discovery` Labs experiment is on. This computer's
  // windows stage and commit through the core (CAN-9911 T14B-2b): main
  // stages Copilot only, and a core outage fails closed, never writing the
  // record here. Remote Control windows keep the main path.
  // Refresh on failure too. A lost commit reply also needs a second
  // notification once the daemon has finished with the lease.
  registerIpcHandler(
    MCP_SERVER_CHANNELS.INSTALL_FOR_HARNESSES,
    async (event, request: unknown) => {
      const { harnessInstallReceipt, ...parsed } =
        harnessInstallRequestSchema.parse(request);
      if (harnessInstallReceipt !== undefined) assertLocalOAuthCaller(event);
      const local = resolveRemoteBridgeSender(event.sender) === null;
      const { staging, records } =
        mcpHarnessStagingThroughCore.withRefresh(installedMcpChanged);
      const deps = { ...harnessInstallDeps, records };
      const install = (
        admission?: McpHarnessInstallAdmission,
      ): ReturnType<typeof installMcpServerForHarnesses> =>
        local
          ? installMcpServerForHarnessesOnCore(
              deps,
              staging,
              mainMcpHarnessStagingFacts,
              parsed,
              admission,
            )
          : installMcpServerForHarnesses(deps, parsed, admission);
      // The window that asked reloads the index it shows; every window
      // rereads installed-item status, so a fresh Add never reads
      // "Unavailable" (not in the installed list).
      const result = configRepository.withServerMutation(
        parsed.serverId,
        async () => {
          if (harnessInstallReceipt === undefined) return install();
          const scope = captureHarnessSaveScope();
          const assertCurrent = (): void => {
            if (!scope?.isCurrent())
              throw new Error('The account changed. Reopen this connection.');
          };
          // Rereads the saved file and checks the keyed receipt, with the
          // account checked before and after the read; never a new receipt.
          const readReceiptedFile = async (): Promise<McpServerFile> => {
            assertCurrent();
            const file = await configRepository.readServerForMutation(
              parsed.serverId,
            );
            assertCurrent();
            const config = file?.server.configs.find((entry) => entry.enabled);
            const receipt = file && scope?.receipt(file);
            if (
              file === undefined ||
              config?.id !== parsed.configId ||
              receipt === undefined ||
              !timingSafeEqual(
                Buffer.from(receipt, 'hex'),
                Buffer.from(harnessInstallReceipt, 'hex'),
              )
            )
              throw new Error(
                'The saved configuration changed. Reopen this connection.',
              );
            return file;
          };
          return install({
            file: await readReceiptedFile(),
            assertCurrent,
            revalidate: async () => {
              await readReceiptedFile();
            },
          });
        },
      );
      return result.finally(installedMcpChanged);
    },
  );

  registerIpcHandler(
    MCP_SERVER_CHANNELS.RETRY_HARNESS_INSTALL,
    async (event, request: unknown) => {
      const parsed = harnessRetryRequestSchema.parse(request);
      const local = resolveRemoteBridgeSender(event.sender) === null;
      const { staging, records } =
        mcpHarnessStagingThroughCore.withRefresh(installedMcpChanged);
      const deps = { ...harnessInstallDeps, records };
      // The window that asked reloads the index it shows; every window
      // rereads installed-item status.
      const result = configRepository.withServerMutation(parsed.serverId, () =>
        local
          ? retryMcpServerHarnessInstallOnCore(
              deps,
              staging,
              mainMcpHarnessStagingFacts,
              parsed,
            )
          : retryMcpServerHarnessInstall(deps, parsed),
      );
      return result.finally(installedMcpChanged);
    },
  );

  registerIpcHandler(MCP_SERVER_CHANNELS.LIST_PROVIDER_CONNECTORS, async () => {
    return listAdvertisedProviderConnectors();
  });

  registerIpcHandler<
    [{ provider: ProviderConnectorProvider; installUrl?: string }],
    void
  >(
    MCP_SERVER_CHANNELS.OPEN_PROVIDER_CONNECTOR_SETTINGS,
    async (_event, request) => {
      // Both inputs arrive over IPC and are validated before they reach the
      // shell: `openExternalGuarded` performs no scheme check of its own.
      // `installUrl` originates in `~/.codex/cache/codex_app_directory`, a
      // file Canopy neither writes nor validates.
      const target = providerConnectorSettingsUrl(request);
      if (target !== null) await openExternalGuarded(target);
    },
  );

  getDaemonMcpCuratedEvents().subscribe((event) => {
    if (event.kind === 'curatedRefreshed') {
      accountChanged();
      return;
    }
    if (event.kind === 'authChanged') {
      sendToAllWindows(MCP_SERVER_CHANNELS.AUTH_CHANGED);
      return;
    }
    if (event.kind === 'serverRemoved') {
      void notifyConfigIndexChanged().catch((error: unknown) => {
        logMainProcessError('MCP inventory notification failed', error);
      });
    }
  });

  registerIpcHandler(MCP_SERVER_CHANNELS.LIST_CURATED, async () =>
    listCuratedMcpServersInDaemon(),
  );

  registerIpcHandler(
    MCP_SERVER_CHANNELS.REFRESH_CURATED,
    async (): Promise<Awaited<ReturnType<typeof refreshCuratedMcpServers>>> => {
      const catalog = await refreshCuratedMcpServersInDaemon(() =>
        refreshCuratedMcpServers(),
      );
      accountChanged();
      return catalog;
    },
  );

  registerIpcHandler(
    MCP_SERVER_CHANNELS.RESOLVE_REMOTE_IMAGE,
    async (_event, url: string, options?: unknown) => {
      const enhanced =
        typeof options === 'object' &&
        options !== null &&
        'enhanced' in options &&
        options.enhanced === true;
      return resolveRemoteImageInDaemon({ url, enhanced });
    },
  );

  registerIpcHandler(MCP_SERVER_CHANNELS.LIST_STATUS, async (event) => {
    // Unbound (CAN-10372), so the daemon sends no Cloud read: main recomputes
    // every row when account MCP is available, and a local-only daemon has
    // no account custody. Main's check and test handlers record each account
    // probe reply, so that health needs no hydration from here.
    const { value: daemonStatuses, servedByDaemon } =
      await listMcpServerStatusesInDaemon(() => listMcpServerStatuses(), {
        windowCall: isLocalWindowCall(event),
      });
    if (!servedByDaemon) return daemonStatuses;
    for (const entry of daemonStatuses) {
      if (entry.lastCheckedAt && shouldHydrateDaemonMcpServerHealth(entry)) {
        const generation = getMcpServerHealthGeneration(entry.serverId);
        recordMcpServerHealth(
          {
            serverId: entry.serverId,
            status:
              entry.reachability === 'unreachable' ? 'unhealthy' : 'healthy',
            message:
              entry.reachability === 'unreachable'
                ? 'Server unreachable'
                : 'Server is responding',
            checkedAt: entry.lastCheckedAt,
          },
          generation,
        );
      }
    }
    if (!accountMcpConnectionsAvailable()) {
      const needsLocalStatus = daemonStatuses.some(
        daemonMcpServerStatusNeedsLocalResolution,
      );
      if (!needsLocalStatus) return daemonStatuses;
    }
    return listMcpServerStatuses();
  });

  registerIpcHandler(
    MCP_SERVER_CHANNELS.LIST_ACCOUNT_CONNECTIONS,
    async (event): Promise<AccountMcpConnectionSummary[]> => {
      // A refresh renews main's account cache on either path, as on develop,
      // so main's own readers (auth preflight, proxy binding) keep current
      // rows when the daemon serves the window (CAN-9911).
      invalidateAccountMcpConnections();
      const account = peekCanopyCloudAccountId();
      let inProcess = false;
      const connections = await listAccountMcpConnectionsOnRoute(
        accountWindowSenderId(event),
        () => {
          inProcess = true;
          return listAccountMcpConnectionSummaries();
        },
      );
      if (inProcess) return connections;
      // Awaited like develop's list, so the cache is ready when the window
      // gets its answer; a failed renewal leaves the cache empty, as a failed
      // develop refresh did, without failing the daemon's answer.
      await listAccountMcpConnections().catch(() => undefined);
      // An account switch while the cache renewed makes these rows another
      // account's: refuse them, as develop's list does on a switch.
      if (peekCanopyCloudAccountId() !== account)
        throw new AccountMcpConnectionError('account-changed');
      return connections;
    },
  );

  // Load single server
  // Replies never carry stored secrets (CAN-4411); see server-secret-view.
  registerIpcHandler(
    MCP_SERVER_CHANNELS.LOAD_SERVER,
    async (event, id: string): Promise<McpServerFileView> => {
      if (!id || !SAFE_ID_RE.test(id)) {
        throw new Error(`Invalid MCP server id: ${id}`);
      }
      const { value } = await loadMcpServerInDaemon(
        id,
        async () => projectMcpServerFile(await readServer(id)),
        { windowCall: isLocalWindowCall(event) },
      );
      return value;
    },
  );

  // Save server (create or update)
  registerIpcHandler(
    MCP_SERVER_CHANNELS.SAVE_SERVER,
    async (
      event,
      server: SaveMcpServerRequest,
      options?: unknown,
    ): Promise<SaveMcpServerResult> => {
      const local = resolveRemoteBridgeSender(event.sender) === null;
      const requested =
        local && options !== undefined
          ? harnessSaveOptionsSchema.parse(options)
          : undefined;
      const scope =
        requested === undefined ? undefined : captureHarnessSaveScope();
      const sender: 'local' | 'controller' = local ? 'local' : 'controller';
      const isUpdate = Boolean(server.definition.id);
      let savedInProcess: McpServerFile | undefined;
      const { value: projected, servedByDaemon } = await saveMcpServerInDaemon(
        {
          definition: server.definition,
          configs: server.configs,
          ...(server.accountConnectionId !== undefined
            ? { accountConnectionId: server.accountConnectionId }
            : {}),
          ...(server.accountRouting !== undefined
            ? { accountRouting: server.accountRouting }
            : {}),
          sender,
        },
        async (assignedId, admitted) => {
          const fallbackRequest =
            !isUpdate && assignedId
              ? {
                  ...server,
                  definition: { ...server.definition, id: assignedId },
                }
              : server;
          savedInProcess = await saveMcpServer(
            fallbackRequest,
            sender,
            isUpdate,
            admitted,
          );
          return projectMcpServerFile(savedInProcess);
        },
        {
          windowCall: isLocalWindowCall(event),
          serializeDaemonCall: (assignedId, fn) =>
            configRepository.withServerMutation(assignedId, () =>
              configRepository.withExternalDiskMutation(fn),
            ),
          ...(!isUpdate
            ? {
                reconcileAfterSendFailure: (
                  assignedId: string,
                ): Promise<McpServerFileView | undefined> =>
                  configRepository.withServerMutation(assignedId, async () => {
                    const existing =
                      await configRepository.readServerForMutation(assignedId);
                    if (!existing) return undefined;
                    const index = await configRepository.readIndex();
                    if (
                      !index.servers.some((entry) => entry.id === assignedId)
                    ) {
                      return undefined;
                    }
                    return projectMcpServerFile(existing);
                  }),
              }
            : {}),
        },
      );
      if (servedByDaemon) {
        const savedId = projected.server.definition.id;
        if (isUpdate) {
          await resyncMcpServerHarnessInstalls(
            harnessInstallDeps,
            savedId,
          ).catch((error: unknown) => {
            logMainProcessWarn(
              '[mcp-harness-installs]',
              `Could not update the install record: ${error instanceof Error ? error.message : String(error)}`,
            );
          });
        }
        await notifyConfigIndexChanged();
        savedInProcess =
          scope?.isCurrent() &&
          scope.identity === requested?.harnessInstallAccountId
            ? await readServer(savedId).catch((): undefined => undefined)
            : undefined;
      }
      const harnessInstallReceipt =
        savedInProcess &&
        scope?.isCurrent() &&
        scope.identity === requested?.harnessInstallAccountId
          ? scope.receipt(savedInProcess)
          : undefined;
      return {
        ...projected,
        ...(harnessInstallReceipt === undefined
          ? {}
          : { harnessInstallReceipt }),
      };
    },
  );

  registerIpcHandler(MCP_SERVER_CHANNELS.REMOVAL_CANDIDATES, () =>
    listMcpRemovalCandidatesThroughCore(),
  );
  registerIpcHandler(
    MCP_SERVER_CHANNELS.INSPECT_REMOVAL,
    async (_event, request: unknown) =>
      inspectMcpRemovalThroughCore(
        InspectMcpRemovalRequestSchema.parse(request),
      ),
  );
  registerIpcHandler(
    MCP_SERVER_CHANNELS.FORCE_REMOVAL,
    async (_event, request: unknown) =>
      forceMcpRemovalThroughCore(ForceMcpRemovalRequestSchema.parse(request)),
  );

  // Delete server
  registerIpcHandler(
    MCP_SERVER_CHANNELS.DELETE_SERVER,
    async (event, id: string) => {
      if (!id || !SAFE_ID_RE.test(id)) {
        throw new Error(`Invalid MCP server id: ${id}`);
      }
      await deleteDeviceMcpServerAndOAuthTokens(id, isLocalWindowCall(event));
    },
  );

  /**
   * The account main is signed in as, read from storage when main holds no
   * snapshot yet; undefined when signed out (the daemon then refuses).
   */
  const mainCloudAccountId = async (): Promise<string | undefined> => {
    const peeked = peekCanopyCloudAccountId();
    const accountId =
      peeked === undefined
        ? (await loadCanopyCloudAccount().catch(() => null))?.account?.id
        : peeked;
    return typeof accountId === 'string' && accountId ? accountId : undefined;
  };
  /**
   * Whether a probe routes to the daemon, and whether it is an account
   * handler's, which never runs in process (CAN-10372).
   */
  const probeRoute = async (
    serverId: string,
    configId: string | undefined,
  ): Promise<
    | { readonly kind: 'main' | 'daemon' }
    | {
        readonly kind: 'account';
        readonly expectedCloudAccountId: string | undefined;
        /** What the probe was routed for; main files its tools under it. */
        readonly resolved: ResolvedTestDefinition;
      }
  > => {
    try {
      const resolved = await resolveDefinitionForTest(serverId, configId);
      const handler =
        resolved.definition.type === 'http'
          ? await resolveStandaloneHttpHandler(resolved.baseDefinition)
          : undefined;
      const account =
        resolved.definition.type === 'http' && handler === 'account';
      // Routing an account probe never reads the local token, which its
      // route never presents (D2).
      const oauthRevision =
        resolved.config && !account
          ? await getMcpOAuthTokenRevision(serverId, resolved.config.id)
          : undefined;
      const eligible = isMcpServerDaemonProbeEligible({
        type: resolved.definition.type,
        handler,
        hasConfig: resolved.config !== undefined,
        oauthRevision,
      });
      if (!eligible) return { kind: 'main' };
      if (!account) return { kind: 'daemon' };
      // Bound to the account main is signed in as: the daemon refuses an
      // unbound probe or another account's custody (D1).
      return {
        kind: 'account',
        expectedCloudAccountId: await mainCloudAccountId(),
        resolved,
      };
    } catch (error) {
      // The index read's outage or not-offered refusal is the answer
      // (CAN-10371): main's body would read the index again and refuse too.
      if (isMcpServerReadRefusal(error)) throw error;
      return { kind: 'main' };
    }
  };
  const probeOptions = (
    event: IpcMainInvokeEvent,
    route: Awaited<ReturnType<typeof probeRoute>>,
  ): McpServerProbeCallOptions => ({
    windowCall: isLocalWindowCall(event),
    ...(route.kind === 'account'
      ? { account: { expectedCloudAccountId: route.expectedCloudAccountId } }
      : {}),
  });

  // Health check
  registerIpcHandler(
    MCP_SERVER_CHANNELS.CHECK_HEALTH,
    async (
      event,
      serverId: string,
      configId?: string,
    ): Promise<McpServerHealthCheckResult> => {
      if (!serverId || !SAFE_ID_RE.test(serverId)) {
        throw new Error(`Invalid MCP server id: ${serverId}`);
      }
      if (configId && !SAFE_ID_RE.test(configId)) {
        throw new Error(`Invalid MCP server config id: ${configId}`);
      }

      const runInProcess = async (): Promise<McpServerHealthCheckResult> => {
        const startTime = Date.now();
        const resolved = await resolveDefinitionForTest(serverId, configId);
        const { definition: def, baseDefinition, config } = resolved;

        let result: McpServerHealthCheckResult;
        let healthGeneration: number;
        if (def.type === 'http') {
          const handler = await resolveStandaloneHttpHandler(baseDefinition);
          // CAN-10372: only the daemon probes account handlers (through the
          // Cloud MCP proxy); main never probes their raw upstream.
          if (handler === 'account')
            throw accountProbeReroutedRefusal(
              'core.catalog.mcpServer.health.check',
            );
          const probeDefinition =
            handler === 'canopy' && config
              ? await withStoredOAuthAuthorization(def, config)
              : def;
          healthGeneration = getMcpServerHealthGeneration(serverId);
          const run = (
            probe: McpServerDefinitionData,
          ): ReturnType<typeof checkHttpHealth> =>
            checkHttpHealth(serverId, config?.id ?? configId, probe, startTime);
          result = await run(probeDefinition);
        } else {
          healthGeneration = getMcpServerHealthGeneration(serverId);
          result = await checkCommandHealth(serverId, configId, def, startTime);
        }
        recordMcpServerHealth(result, healthGeneration);
        return result;
      };

      const route = await probeRoute(serverId, configId);
      if (route.kind === 'main') return runInProcess();
      const healthGeneration = getMcpServerHealthGeneration(serverId);
      const { value, servedByDaemon, accountProbeStale } =
        await checkMcpServerHealthInDaemon(
          serverId,
          configId,
          runInProcess,
          probeOptions(event, route),
        );
      if (servedByDaemon && accountProbeStale !== true) {
        recordMcpServerHealth(value, healthGeneration);
      }
      return value;
    },
  );

  // Connection test
  registerIpcHandler(
    MCP_SERVER_CHANNELS.TEST_CONNECTION,
    async (
      event,
      serverId: string | VerifyMcpOAuthConnectionRequest,
      configId?: string,
    ): Promise<
      McpServerTestConnectionResult | VerifyMcpOAuthConnectionResult
    > => {
      if (typeof serverId === 'string') {
        if (!serverId || !SAFE_ID_RE.test(serverId)) {
          throw new Error(`Invalid MCP server id: ${serverId}`);
        }
        if (configId && !SAFE_ID_RE.test(configId)) {
          throw new Error(`Invalid MCP server config id: ${configId}`);
        }
        const route = await probeRoute(serverId, configId);
        if (route.kind === 'main') {
          return testMcpServerConnection(serverId, configId);
        }
        const healthGeneration = getMcpServerHealthGeneration(serverId);
        const {
          value,
          servedByDaemon,
          accountConnectionId,
          accountConnectionRevision,
          accountProbeStale,
        } = await testMcpServerConnectionInDaemon(
          serverId,
          configId,
          () => testMcpServerConnection(serverId, configId),
          probeOptions(event, route),
        );
        // The daemon dropped a result probed under a since-replaced
        // credential; the renderer still gets it, but no cache keeps it.
        if (accountProbeStale === true) return value;
        if (
          servedByDaemon &&
          recordMcpServerHealth(
            healthFromConnectionTest(value),
            healthGeneration,
          )
        ) {
          notifyDesktopInventoryChanged(['mcp_servers']);
        }
        // The daemon never writes an account server's tools (R2s-b debt):
        // main caches them under its own fingerprint, as develop did.
        if (servedByDaemon && route.kind === 'account')
          await writeConnectionTestTools(
            serverId,
            value,
            route.resolved,
            accountConnectionId !== undefined &&
              accountConnectionRevision !== undefined
              ? { id: accountConnectionId, revision: accountConnectionRevision }
              : null,
          );
        return value;
      }
      const target = deviceOAuthVerification.parse(serverId);
      assertLocalOAuthCaller(event);
      if (event.sender.isDestroyed()) return { status: 'failed' };
      const accountAtAdmission = peekCanopyCloudAccountIdentity();
      if (
        accountAtAdmission !== undefined &&
        (accountAtAdmission || null) !== target.expectedAccountId
      )
        return { status: 'failed' };
      const generation = accountGeneration;
      const verification = verifications.begin(
        deviceDocumentId(event),
        target.verificationId,
        target.serverId,
        target.configId,
        target.deadlineMs,
      );
      if (!verification) return { status: 'failed' };
      try {
        validateId(target.serverId, 'MCP server id');
        validateId(target.configId, 'MCP server config id');
        const isCurrent = await deviceScope(event, target.expectedAccountId);
        const scopeIsCurrent = (): boolean =>
          verification.isCurrent() &&
          generation === accountGeneration &&
          isCurrent();
        if (!scopeIsCurrent()) return { status: 'failed' };
        const {
          server: { definition, configs },
        } = await readServer(target.serverId);
        const config = configs.find(
          (candidate) => candidate.id === target.configId,
        );
        if (
          !config?.enabled ||
          definition.type !== 'http' ||
          (target.configurationRevision !== undefined &&
            deviceConfigurationRevision(definition, config) !==
              target.configurationRevision) ||
          (await resolveStandaloneHttpHandler(definition, {
            signal: verification.signal,
          })) !== 'canopy' ||
          !scopeIsCurrent()
        )
          return { status: 'failed' };
        return await verifyDeviceTools(
          definition,
          config,
          scopeIsCurrent,
          verification.signal,
        );
      } catch {
        return { status: 'failed' };
      } finally {
        verification.finish();
      }
    },
  );

  registerIpcHandler(
    MCP_SERVER_CHANNELS.GET_TOOLS,
    async (
      event,
      serverId: string,
      configId?: string,
    ): Promise<McpServerToolsCacheEntry | null> => {
      const connection =
        typeof serverId === 'string'
          ? await accountConnectionForTools(serverId, configId)
          : undefined;
      if (connection) {
        // CAN-10372: discovered by the daemon through the Cloud MCP proxy on
        // its own credential, bound to main's account; never in process.
        return discoverAccountMcpToolsInDaemon(
          connection.id,
          await mainCloudAccountId(),
          { windowCall: isLocalWindowCall(event) },
        );
      }
      validateId(serverId, 'MCP server id');
      if (configId) validateId(configId, 'MCP server config id');
      const file = await readServer(serverId);
      const config = configId
        ? file.server.configs.find((entry) => entry.id === configId)
        : (file.server.configs.find((entry) => entry.enabled) ??
          file.server.configs[0]);
      if (configId && !config) {
        throw new Error(`Config ${configId} not found on server ${serverId}`);
      }
      if (!config) return null;
      const oauthRevision = await getMcpOAuthTokenRevision(serverId, config.id);
      const indexEntry = await readMcpAccountIndexEntry(serverId);
      const preferences = await readPreferencesFile();
      const effectiveHandler = getMcpHttpAuthDefault(
        file.server.definition,
        indexEntry,
        preferences.mcpHttpAuthDefaultHandler ?? DEFAULT_MCP_HTTP_AUTH_HANDLER,
      );
      if (effectiveHandler === 'account') {
        return getMcpToolsCacheEntry(
          serverId,
          config.id,
          await mcpToolsSourceFingerprint(
            file.server.definition,
            config,
            oauthRevision,
          ),
        );
      }
      const { value } = await getMcpServerToolsInDaemon(
        serverId,
        config.id,
        oauthRevision,
        async () =>
          getMcpToolsCacheEntry(
            serverId,
            config.id,
            await mcpToolsSourceFingerprint(
              file.server.definition,
              config,
              oauthRevision,
            ),
          ),
        { windowCall: isLocalWindowCall(event) },
      );
      return value;
    },
  );

  registerIpcHandler(
    MCP_SERVER_CHANNELS.LIST_DETECTED,
    async (event, request: ListDetectedMcpServersRequest) => {
      const selections = request.selections;
      const readCollection = createInventoryCollectionReader();
      if (
        await selectionNeedsMainOnlyDetectedInventory(
          selections,
          readCollection,
        )
      ) {
        return listDetectedMcpServersForSelections(selections, readCollection);
      }
      const { value, servedByDaemon } = await listDetectedMcpServersInDaemon(
        {
          collectionIds: selections.collectionIds,
          ...(selections.bundleIds !== undefined
            ? { bundleIds: selections.bundleIds }
            : {}),
          pluginRefs: selections.pluginRefs,
          ...(selections.mcpServerRefs !== undefined
            ? { mcpServerRefs: selections.mcpServerRefs }
            : {}),
          ...(selections.mcpHttpAuthPreferences !== undefined
            ? { mcpHttpAuthPreferences: selections.mcpHttpAuthPreferences }
            : {}),
        },
        () => listDetectedMcpServersForSelections(selections, readCollection),
        { windowCall: isLocalWindowCall(event) },
      );
      if (!servedByDaemon) return value;
      return {
        servers: await overlayDetectedStandaloneOAuthState(value.servers),
        warnings: value.warnings,
      };
    },
  );

  registerIpcHandler(
    MCP_SERVER_CHANNELS.CANCEL_OAUTH_LOGIN,
    async (
      event,
      flowId: string | McpOAuthAttemptKey | { verificationId: string },
    ) => {
      if (typeof flowId === 'object') {
        assertLocalOAuthCaller(event);
        const cancellation = deviceOAuthCancellation.parse(flowId);
        const documentId = deviceDocumentId(event);
        if ('verificationId' in cancellation) {
          verifications.cancel(documentId, cancellation.verificationId);
          return;
        }
        verifications.cancelRunning(
          documentId,
          `start:${cancellation.attemptId}`,
        );
        return attempts.cancel(documentId, cancellation.attemptId);
      }
      if (typeof flowId !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(flowId)) {
        throw new Error('Invalid sign-in identifier.');
      }
      await attempts.cancelByFlow(
        documentIds.has(event.sender) ? deviceDocumentId(event) : undefined,
        flowId,
      );
    },
  );

  const isDeviceSignInConfigurationCurrent = async (
    request: Pick<
      StartMcpOAuthLoginRequest,
      'serverId' | 'configId' | 'configurationRevision'
    >,
  ): Promise<boolean> => {
    const { serverId } = request;
    if (!serverId) return false;
    const current = await configRepository.readServerForMutation(serverId);
    if (!current) return false;
    const { definition, configs } = current.server;
    const selected = configs.find((entry) => entry.id === request.configId);
    return (
      selected?.enabled === true &&
      definition.type === 'http' &&
      deviceConfigurationRevision(definition, selected) ===
        request.configurationRevision &&
      (await resolveStandaloneHttpHandler(definition)) === 'canopy'
    );
  };

  const startStandalone = async (
    event: IpcMainInvokeEvent,
    request: StartMcpOAuthLoginRequest,
    attempt?: McpOAuthAttempt & { attemptId: string },
  ): Promise<StartMcpOAuthLoginResponse> => {
    if (!request.serverId || !SAFE_ID_RE.test(request.serverId)) {
      throw new Error(`Invalid MCP server id: ${request.serverId}`);
    }
    if (!request.configId || !SAFE_ID_RE.test(request.configId)) {
      throw new Error(`Invalid MCP server config id: ${request.configId}`);
    }
    // Keyed attempts are local-only (assertLocalOAuthCaller).
    const remote = attempt ? undefined : remoteOAuthSignIn(event, request);

    const file = await readServer(request.serverId);
    const handler = await resolveStandaloneHttpHandler(file.server.definition);
    if (handler === 'account' || (attempt && handler !== 'canopy'))
      throw new Error(MCP_ACCOUNT_RECONNECT_DETAIL);
    const { definition, configs } = file.server;
    const config = configs.find((entry) => entry.id === request.configId);
    if (!config) {
      throw new Error(
        `Config ${request.configId} not found on server ${request.serverId}`,
      );
    }
    if (definition.type !== 'http') {
      throw new Error('OAuth is only supported for HTTP MCP servers.');
    }

    const probeInputs = standaloneMcpOAuthProbeInputs(definition, config);
    if (
      attempt &&
      (!config.enabled ||
        deviceConfigurationRevision(definition, config) !==
          request.configurationRevision)
    )
      throw new Error(
        'The server configuration changed. Test the connection again.',
      );
    const configurationIsCurrent = (): Promise<boolean> =>
      isDeviceSignInConfigurationCurrent(request);
    attempt?.assertStarting();
    let loginProbe: McpOAuthLogin['probe'] = { kind: 'required' };
    let rejectedRevision = request.rejectedOAuthTokenRevision;
    if (attempt && probeInputs && !rejectedRevision) {
      const probe = verifications.begin(
        deviceDocumentId(event),
        `start:${attempt.attemptId}`,
        definition.id,
        config.id,
        request.startDeadlineMs ?? 0,
      );
      if (!probe) throw new Error('Could not test the server connection.');
      const verification = await verifyDeviceTools(
        definition,
        config,
        () => attempt.isLive() && probe.isCurrent(),
        probe.signal,
      ).finally(probe.finish);
      attempt.assertStarting();
      if (verification.status === 'ready')
        loginProbe = {
          kind: 'verified',
          usedAuthorization: verification.usedAuthorization,
        };
      else if (verification.status === 'failed')
        loginProbe = { kind: 'failed' };
      else rejectedRevision = verification.rejectedOAuthTokenRevision;
    } else if (!attempt) {
      loginProbe = await discoverLoginProbe(probeInputs, definition, config);
    }
    const login = await startMcpOAuthLoginInDaemon(loginProbe);
    attempt?.assertStarting();
    if (login.status === 'completed') return login;
    if (login.status === 'failed')
      throw new Error('Could not test the server connection.');
    const proxyPort = await mcpOAuthCallbackPort(remote !== undefined);
    const definitionForOAuth: McpServerDefinitionData = definition.oauth
      ? definition
      : {
          ...definition,
          oauth: { usePkce: true },
        };
    const result = await getMcpOAuthCoordinator().start({
      state: login.state,
      definition: definitionForOAuth,
      attempt,
      ...(attempt && {
        configurationIsCurrent,
        commitCredential: (save): Promise<string | undefined> =>
          configRepository.withServerMutation(definition.id, async () => {
            if (
              !attempt.isLive() ||
              !(await configurationIsCurrent()) ||
              !attempt.isLive()
            )
              return undefined;
            return save();
          }),
      }),
      rejectedOAuthTokenRevision: rejectedRevision,
      config,
      proxyPort,
      force: request.force,
      browser: request.browser,
      presenterWebContentsId: event.sender.id,
      ...(remote ? { remote } : {}),
    });
    if (result.status === 'completed') {
      attempt?.assertStarting();
      await refreshCodexSessionsAfterMcpOAuth({
        serverId: definitionForOAuth.id,
        configId: config.id,
      });
    }
    return result;
  };

  registerIpcHandler(
    MCP_SERVER_CHANNELS.START_OAUTH_LOGIN,
    async (
      event,
      request: StartMcpOAuthLoginRequest | { pollAttemptId: string },
    ) => {
      if ('pollAttemptId' in request) {
        assertLocalOAuthCaller(event);
        return attempts.poll(
          deviceDocumentId(event),
          attemptIdSchema.parse(request.pollAttemptId),
        );
      }
      if (request.attemptId !== undefined) {
        assertLocalOAuthCaller(event);
        const keyed = keyedDeviceStart.safeParse(request);
        if (!keyed.success) return { status: 'failed' };
        try {
          validateId(keyed.data.serverId, 'MCP server id');
          validateId(keyed.data.configId, 'MCP server config id');
          const documentId = deviceDocumentId(event);
          const isCurrent = await deviceScope(
            event,
            keyed.data.expectedAccountId,
          );
          return await attempts.start(
            documentId,
            keyed.data,
            () => documentIds.get(event.sender) === documentId && isCurrent(),
            (attempt) =>
              startStandalone(event, keyed.data, {
                ...attempt,
                attemptId: keyed.data.attemptId,
              }),
            () => isDeviceSignInConfigurationCurrent(keyed.data),
          );
        } catch {
          return { status: 'failed' };
        }
      }
      if (
        request.startDeadlineMs !== undefined ||
        request.configurationRevision !== undefined ||
        request.rejectedOAuthTokenRevision !== undefined ||
        request.expectedAccountId !== undefined
      )
        throw new Error('A sign-in attempt is required.');
      if (request.plugin) {
        const remote = remoteOAuthSignIn(event, request);
        const pluginServer = await resolvePluginOAuthTarget(request.plugin);
        const probeInputs = pluginMcpOAuthProbeInputs(
          pluginServer.identity,
          pluginServer.rawValue,
        );
        const login = await startMcpOAuthLoginInDaemon(
          await discoverLoginProbe(
            probeInputs,
            pluginServer.definition,
            pluginServer.config,
          ),
        );
        if (login.status === 'completed') return login;
        if (login.status === 'failed')
          throw new Error('Could not test the server connection.');
        const proxyPort = await mcpOAuthCallbackPort(remote !== undefined);
        const result = await getMcpOAuthCoordinator().start({
          state: login.state,
          definition: pluginServer.definition,
          config: pluginServer.config,
          proxyPort,
          force: request.force,
          browser: request.browser,
          presenterWebContentsId: event.sender.id,
          ...(remote ? { remote } : {}),
        });
        if (result.status === 'completed') {
          await refreshCodexSessionsAfterMcpOAuth({
            serverId: pluginServer.definition.id,
            configId: pluginServer.config.id,
          });
        }
        return result;
      }

      return startStandalone(event, request);
    },
  );

  registerIpcHandler(
    MCP_SERVER_CHANNELS.CLEAR_OAUTH_TOKEN,
    async (_event, request: ClearMcpOAuthTokenRequest) => {
      if (!request.serverId || !SAFE_ID_RE.test(request.serverId)) {
        throw new Error(`Invalid MCP server id: ${request.serverId}`);
      }
      if (!request.configId || !SAFE_ID_RE.test(request.configId)) {
        throw new Error(`Invalid MCP server config id: ${request.configId}`);
      }
      await clearMcpOAuthToken(request.serverId, request.configId);
    },
  );
}

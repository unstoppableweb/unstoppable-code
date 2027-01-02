import { urlPreservingText } from '@canopy/protocol/zod-compat';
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
  type McpServerVaultSlots,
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
import { CanopyCloudClientError } from '../canopy-cloud/client';
import { rewriteMcpServerRefs } from '../mcp/server-ref-rewrite';
import {
  excludeMcpScopeClaimProjects,
  readMcpScopeProjects,
  startMcpScopeAccountFills,
} from '../mcp/scope-account-fill-runner';
import { getMcpHttpAuthDefault } from '@canopy/execution-engine/lib/mcp-http-auth';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import { readMcpAccountIndexEntry } from '../mcp/account-routing';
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
  forceRemovalInDaemon,
} from '../lib/daemon-mcp-curated-route';
import {
  CORE_INTEGRATION_MCP_OAUTH_ERROR_CODES,
  McpScopeFillSchema,
  MCP_SCOPE_CLAIM_EXCLUSIONS_MAX,
  readMcpRemovalSavesHeld,
  type CatalogMcpServerConnectionVerifyResult,
  type CatalogMcpServerDeletePrecondition,
  type CatalogMcpServerLeafIdentity,
  type CoreIntegrationMcpOAuthSignInStartParams,
  CoreIntegrationMcpOAuthClaudeCodeSignInCancelParamsSchema,
  CoreIntegrationMcpOAuthClaudeCodeSignInRunParamsSchema,
} from '@canopy/protocol/canopy-core';
import type {
  ForceMcpRemovalRequest,
  ForceMcpRemovalResult,
  ForceMcpRemovalWindowResult,
} from '@canopy/protocol/mcp-removal';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  accountProbeReroutedRefusal,
  checkMcpServerHealthInDaemon,
  deleteMcpServerInDaemon,
  discoverAccountMcpToolsInDaemon,
  getMcpServerToolsInDaemon,
  isMcpServerReadRefusal,
  isUnconfirmedMcpServerWrite,
  listDetectedMcpServersInDaemon,
  loadMcpServerInDaemon,
  loadMcpServerIndexInDaemon,
  readMcpServerIndexFromDaemon,
  readMcpServerViewFromDaemon,
  removeMcpServerInDaemon,
  saveMcpServerInDaemon,
  setMcpConfigEnabledInDaemon,
  McpSignInRefusal,
  cancelClaudeCodeMcpSignInInDaemon,
  cancelMcpSignInInDaemon,
  runClaudeCodeMcpSignInInDaemon,
  clearMcpOAuthTokenInDaemon,
  completeMcpSignInInDaemon,
  mcpSignInUnavailableError,
  isMcpSignInConfigurationCurrentInDaemon,
  startMcpSignInInDaemon,
  testMcpServerConnectionInDaemon,
  verifyMcpConnectionInDaemon,
  waitForMcpSignInCallbackInDaemon,
  type McpServerProbeCallOptions,
  type McpServerReadOptions,
  type McpServerRemovalDaemon,
  type McpServerRemovalLocalStep,
} from '../lib/daemon-mcp-server-route';
import type { BrowserWindow, IpcMainInvokeEvent, WebContents } from 'electron';
import {
  DEFAULT_MCP_HTTP_AUTH_HANDLER,
  type PreferencesData,
} from '@canopy/desktop-shared/types';
import { sameMcpRemovalLeaf } from '@canopy/core-runtime/node/catalog/mcp-removal-evidence';
import { mcpServerRedactedForRevision } from '@canopy/core-runtime/node/catalog/mcp-server-security';
import { deviceMcpAccountMoveServer } from '../mcp/device-mcp-execution-values';
import {
  ExecutionSecretSourceUnavailableError,
  MCP_SERVER_PROBE_SECRETS_UNAVAILABLE_REPAIR,
} from '@canopy/core-runtime/node/execution-secrets';
import { readIpcOperationFailure } from '@canopy/desktop-shared/ipc/operation-failure';
import { MCP_SERVER_CHANNELS } from '@canopy/desktop-shared/constants/mcp-server-channels';
import type {
  AccountMcpConnectionSummary,
  SaveMcpServerRequest,
  SaveMcpServerResult,
  ClearMcpOAuthTokenRequest,
  ListDetectedMcpServersRequest,
  McpProxyState,
  McpServerFile,
  McpServerFileView,
  McpServerIndexEntry,
  McpServersIndexFile,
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
import { AccountMcpConnectionError } from '@canopy/execution-engine/types/mcp-servers';
import { sanitizeEnvVars } from '@canopy/execution-engine/lib/mcp-security';
import {
  projectMcpServerFile,
  requireMcpServerFileValues,
  resolveAccountSecretInputs,
} from '../mcp/server-secret-view';
import { resolveRemoteBridgeSender } from '../remote-control/host/bridge-window';
import {
  asyncRemovalCheck,
  remoteBridgeRemovalCheck,
} from '../remote-control/host/removal-authorization';
import { StoredSecretError } from '../lib/stored-secrets';
import {
  readPreferencesFile,
  syncPreferencesFromAuthority,
  updatePreferencesFile,
} from '../lib/preferences-store';
import { getMcpHttpProxyService } from '../mcp/http-proxy-service';
import { resumeChatsAfterMcpOAuthSuccess } from '../lib/auth-failure-resume';
import { setMcpOAuthSettledListener } from '../mcp/oauth-settled';
import {
  getMcpOAuthCoordinator,
  setMcpSignInHostPorts,
  type McpSignInKeyedStart,
  type StartMcpSignInInput,
} from '../mcp/oauth-coordinator';
import {
  mcpRemoteSignInFor,
  type McpRemoteSignInTarget,
} from '../mcp/remote-sign-in';
import { McpOAuthAttempts } from '../mcp/oauth-attempts';
import { waitForFirstMcpOAuthSeedAttempt } from '../mcp/oauth-seed-attempt';
import { McpVerificationAttempts } from '../mcp/verification-attempts';
import { revokeMcpOAuthCredentialScope } from '../mcp/oauth-credentials';
import {
  McpOAuthFactsUnavailableError,
  readMcpOAuthTokenRevision,
  readMcpOAuthToolsCacheRevision,
  setMcpOAuthFactsChangedListener,
} from '../mcp/oauth-facts-cache';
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
import { recordMcpHttpOAuthRequirement } from '../mcp/oauth-probe';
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
  inProcessProbeDefinition,
  type McpInProcessProbe,
  refuseUnattachedAuthVerdict,
  mcpToolsSource,
  mcpToolsSourceFingerprint,
  mergeConfigIntoDefinition,
  setMcpConnectionTestRoute,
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
  clearAllMcpServerAuthHealthCache,
  clearMcpServerAuthHealthCache,
  getMcpServerHealthGeneration,
  recordMcpServerHealth,
  shouldHydrateDaemonMcpServerHealth,
} from '../mcp/connection-status';
import { dropAccountMcpReauthMarks } from '../mcp/account-reauth-reports';
import { noteAccountMcpSignedIn } from '../mcp/account-route-status';
import {
  listMcpServerStatuses,
  readMainCloudAccountId,
} from '../mcp/server-status-list';
import { refreshCodexSessionsAfterMcpOAuth } from '@canopy/core-runtime/node/agent/session';
import { MCP_ACCOUNT_RECONNECT_DETAIL } from '../mcp/account-copy';
import {
  captureMcpRefRewriteOutcome,
  mcpRemovalIncompleteCode,
  recordMcpRefRewriteFailure,
  inMcpRefRewritePhase,
  unwrapMcpRefRewriteOutcome,
  type McpRefRewriteOutcome,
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
function harnessSaveReceipt(
  file: McpServerFile,
  identity: string | null,
  generation: number,
): string | undefined {
  const { definition, configs } = mcpServerRedactedForRevision(file.server);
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
      .string()
      .regex(/^(missing|[A-Za-z0-9_-]{1,128})$/)
      .optional(),
    browser: z.literal('external').optional(),
    force: z.literal(false).optional(),
  })
  .strict();

async function listAccountMcpConnectionSummaries(): Promise<
  AccountMcpConnectionSummary[]
> {
  const connections = await listAccountMcpConnections({
    preserveAccountReadErrors: true,
  }).catch((error: unknown) => {
    if (
      error instanceof CanopyCloudClientError &&
      (error.code === 'missing-api-key' ||
        error.code === 'unsupported-capability')
    )
      return [];
    throw error;
  });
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
      enabled,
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
      ...(enabled === undefined ? {} : { enabled }),
      ...(label ? { label } : {}),
      ...(isDefault === undefined ? {} : { isDefault }),
    }),
  );
}

function accountWindowSenderId(event: IpcMainInvokeEvent): number | undefined {
  return resolveRemoteBridgeSender(event.sender) === null
    ? event.sender.id
    : undefined;
}

function isLocalWindowCall(event: IpcMainInvokeEvent | undefined): boolean {
  const sender = event?.sender;
  return sender != null && resolveRemoteBridgeSender(sender) === null;
}

function assertLocalOAuthCaller(event: IpcMainInvokeEvent): void {
  if (resolveRemoteBridgeSender(event.sender) !== null)
    throw new Error('Open this sign-in on the desktop.');
}

async function runClaudeCodeSignInForWindow(
  sender: WebContents,
  params: Parameters<typeof runClaudeCodeMcpSignInInDaemon>[0],
): ReturnType<typeof runClaudeCodeMcpSignInInDaemon> {
  const onGone = (): void => {
    void cancelClaudeCodeMcpSignInInDaemon(params.signInId).catch(
      (error: unknown) =>
        logMainProcessError('Claude Code MCP login cancel failed', error),
    );
  };
  sender.once('destroyed', onGone);
  sender.once('render-process-gone', onGone);
  sender.once('did-navigate', onGone);
  try {
    return await runClaudeCodeMcpSignInInDaemon(params);
  } finally {
    sender.removeListener('destroyed', onGone);
    sender.removeListener('render-process-gone', onGone);
    sender.removeListener('did-navigate', onGone);
  }
}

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
    customUrl: urlPreservingText()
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
  return new McpConfigRemovalService({ repository: configRepository });
}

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

const forcedRemovalHost: ForcedRemovalHost = {
  repository: configRepository,
  daemon: {
    force: forceRemovalInDaemon,
    confirmCredentials: confirmRemovalCredentialsInDaemon,
  },
  removed: publishMcpServerRemoved,
  refreshPreferences: syncPreferencesFromAuthority,
};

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

async function deleteDeviceMcpServerAndOAuthTokens(
  id: string,
  beforeSend?: () => Promise<void>,
): Promise<void> {
  await configRepository.withServerMutation(id, async () => {
    try {
      await deleteMcpServerInDaemon(id, beforeSend);
    } catch (error) {
      if (isUnconfirmedMcpServerWrite(error))
        throw recordMcpRefRewriteFailure(
          error,
          'serverUnlink',
          mcpRemovalIncompleteCode('serverUnlink', false),
        );
      if (!(error instanceof McpOrdinaryRemovalError)) throw error;
      throw recordedRemovalFailure(error);
    }
    await publishMcpServerRemoved(id);
  });
}

function recordedRemovalFailure(
  error: McpOrdinaryRemovalError,
): McpOrdinaryRemovalError {
  const phase = removalPhaseOf(error);
  return recordMcpRefRewriteFailure(
    error,
    phase,
    error.phase === 'preflight' && error.effects === 'none'
      ? 'removalRefused'
      : mcpRemovalIncompleteCode(phase, error.serverUnlinked),
  );
}

function planPrecondition(
  source: CatalogMcpServerLeafIdentity | null,
): CatalogMcpServerDeletePrecondition {
  return source === null ? { absentOnly: true } : { source };
}

type PendingUninstall = NonNullable<
  PreferencesData['pendingInstalledItemUninstalls']
>[number];

function targetsServer(entry: PendingUninstall, serverId: string): boolean {
  return (
    entry.target.kind === 'mcp-server' && entry.target.serverId === serverId
  );
}

function retireEntrySource(
  entry: PendingUninstall,
): CatalogMcpServerLeafIdentity | undefined {
  return entry.context === undefined &&
    entry.refs.length === 0 &&
    entry.harnessKeep === undefined &&
    entry.mcpRemoval?.version === 2
    ? entry.mcpRemoval.source
    : undefined;
}

function isRetireEntryFor(
  entry: PendingUninstall,
  serverId: string,
  source: CatalogMcpServerLeafIdentity,
): boolean {
  const recorded = retireEntrySource(entry);
  return (
    targetsServer(entry, serverId) &&
    recorded !== undefined &&
    sameMcpRemovalLeaf(recorded, source)
  );
}

async function recordRetireEntry(
  serverId: string,
  source: CatalogMcpServerLeafIdentity,
): Promise<boolean> {
  const entry: PendingUninstall = {
    target: { kind: 'mcp-server', serverId },
    refs: [],
    mcpRemoval: { version: 2, source },
  };
  const outcome = { owned: false };
  try {
    await updatePreferencesFile((current) => {
      outcome.owned = false;
      const entries = current.pendingInstalledItemUninstalls ?? [];
      const matching = entries.filter((pending) =>
        targetsServer(pending, serverId),
      );
      if (matching.length === 0) {
        outcome.owned = true;
        return { pendingInstalledItemUninstalls: [...entries, entry] };
      }
      const only = matching.length === 1 ? matching[0] : undefined;
      if (only === undefined || retireEntrySource(only) === undefined)
        return null;
      outcome.owned = true;
      if (isRetireEntryFor(only, serverId, source)) return null;
      return {
        pendingInstalledItemUninstalls: entries.map((pending) =>
          pending === only ? entry : pending,
        ),
      };
    });
  } catch (error) {
    logMainProcessWarn('MCP retire cleanup entry could not be saved', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return false;
  }
  if (!outcome.owned)
    logMainProcessWarn('MCP retire left another pending uninstall in place', {
      serverId,
    });
  return outcome.owned;
}

async function dropRetireEntry(
  serverId: string,
  source: CatalogMcpServerLeafIdentity,
): Promise<void> {
  try {
    await updatePreferencesFile((current) => {
      const entries = current.pendingInstalledItemUninstalls ?? [];
      const kept = entries.filter(
        (pending) => !isRetireEntryFor(pending, serverId, source),
      );
      return kept.length === entries.length
        ? null
        : { pendingInstalledItemUninstalls: kept };
    });
  } catch (error) {
    logMainProcessWarn('MCP retire cleanup entry could not be dropped', {
      error: error instanceof Error ? error.name : 'unknown',
    });
  }
}

async function retireResumeSource(
  serverId: string,
): Promise<CatalogMcpServerLeafIdentity | undefined> {
  const absent = await configRepository.readServerForMutation(serverId).then(
    (current) => current === undefined,
    (): boolean => false,
  );
  if (!absent) return undefined;
  const pending = await readPreferencesFile().then(
    (preferences) => preferences.pendingInstalledItemUninstalls ?? [],
    (): PendingUninstall[] => [],
  );
  const matching = pending.filter((entry) => targetsServer(entry, serverId));
  return matching.length === 1 ? retireEntrySource(matching[0]) : undefined;
}

class RetireChanged extends Error {
  constructor() {
    super('The retired MCP server changed.');
    this.name = 'RetireChanged';
  }
}

function removalPhaseOf(
  error: McpOrdinaryRemovalError,
):
  | Exclude<McpOrdinaryRemovalError['phase'], 'preflight' | 'revalidation'>
  | 'removalPreflight'
  | 'removalRevalidation' {
  return error.phase === 'preflight'
    ? 'removalPreflight'
    : error.phase === 'revalidation'
      ? 'removalRevalidation'
      : error.phase;
}

async function removeServerAndOAuthTokensAfterMovingRefs(
  request: RewriteMcpServerRefsRequest,
  retire: NonNullable<RewriteMcpServerRefsRequest['retire']>,
): Promise<RewriteMcpServerRefsResponse> {
  const serverId = retire.serverId;
  const unchanged: RewriteMcpServerRefsResponse = {
    globalDefaults: false,
    workspaces: 0,
    chats: 0,
    retired: 'changed',
  };
  return configRepository.withServerMutation(serverId, async () => {
    const guardRead = await readMcpServerViewFromDaemon(serverId);
    const current =
      guardRead.kind === 'found'
        ? await inMcpRefRewritePhase('retirementGuard', async () =>
            (await resolveStandaloneHttpHandler(
              guardRead.file.server.definition,
            )) === 'canopy'
              ? stableStringify(guardRead.file.server)
              : undefined,
          )
        : undefined;
    const resumeSource =
      current === retire.fingerprint
        ? undefined
        : current === undefined
          ? await retireResumeSource(serverId)
          : undefined;
    if (current !== retire.fingerprint && resumeSource === undefined)
      return unchanged;
    const state: {
      result: RewriteMcpServerRefsResponse;
      refsMoved: boolean;
      owned: CatalogMcpServerLeafIdentity | undefined;
    } = { result: unchanged, refsMoved: false, owned: resumeSource };
    const moveRefs = async (): Promise<void> => {
      state.result = await rewriteMcpServerRefs({
        from: request.from,
        to: request.to,
      });
      state.refsMoved = true;
    };
    const stillCurrent = async (): Promise<boolean> => {
      const read = await inMcpRefRewritePhase(
        'retirementGuard',
        () => readMcpServerViewFromDaemon(serverId),
        'retirementFailed',
      );
      return (
        read.kind === 'found' &&
        stableStringify(read.file.server) === retire.fingerprint
      );
    };
    const steps: RetireSteps =
      resumeSource === undefined
        ? {
            afterSource: async (planned) => {
              if (planned === null) throw new RetireChanged();
              await moveRefs();
              if (!(await stillCurrent())) throw new RetireChanged();
              if (await recordRetireEntry(serverId, planned))
                state.owned = planned;
            },
          }
        : { afterSource: moveRefs };
    try {
      await removeMcpServerInDaemon(serverId, (daemon, local) =>
        removeDeviceServerOnDaemon(
          serverId,
          daemon,
          local,
          resumeSource === undefined ? {} : { expectedSource: resumeSource },
          steps,
        ),
      );
    } catch (error) {
      if (error instanceof RetireChanged)
        return state.refsMoved
          ? { ...state.result, retired: 'changed' }
          : unchanged;
      const owned = state.owned;
      if (
        resumeSource !== undefined &&
        error instanceof McpOrdinaryRemovalError &&
        error.code === 'source_changed'
      ) {
        await dropRetireEntry(serverId, resumeSource);
        return { ...state.result, retired: 'changed' };
      }
      if (
        resumeSource === undefined &&
        owned !== undefined &&
        removalChangedNothing(error)
      )
        await dropRetireEntry(serverId, owned);
      if (state.refsMoved)
        throw recordMcpRefRewriteFailure(
          error,
          error instanceof McpOrdinaryRemovalError
            ? removalPhaseOf(error)
            : 'serverUnlink',
          'retirementFailed',
        );
      if (error instanceof McpOrdinaryRemovalError)
        throw recordedRemovalFailure(error);
      throw error;
    }
    if (state.owned !== undefined) await dropRetireEntry(serverId, state.owned);
    return { ...state.result, retired: 'removed' };
  });
}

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

export function isCommandSafe(command: string | undefined): boolean {
  return isMcpServerCommandAllowed(command);
}

function commandRefusal(command: string): string {
  return mcpServerCommandRefusal(command) ?? `${command} can't start a server.`;
}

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

async function notifyConfigIndexChanged(): Promise<void> {
  try {
    notifyDesktopInventoryChanged(['mcp_servers']);
  } catch (error) {
    logMainProcessError('MCP inventory notification failed', error);
  }
  await notifyInstalledItemsOfIndexChange();
}

async function notifyInstalledItemsOfIndexChange(): Promise<void> {
  try {
    const { notifyInstalledItemsChanged } =
      await import('../installed-items/installed-item-events');
    notifyInstalledItemsChanged();
  } catch (error) {
    logMainProcessError('MCP inventory notification failed', error);
  }
}

export function readServer(id: string): Promise<McpServerFile> {
  return configRepository.readServer(id);
}

const MCP_SERVER_SECRETS_UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  'core.catalog.mcpServer.serverSecretsUnavailable',
  'core.integration.mcpOAuth.serverSecretsUnavailable',
]);

function isMcpServerSecretsRefusal(error: unknown): boolean {
  if (error instanceof ExecutionSecretSourceUnavailableError) return true;
  const code =
    error instanceof McpSignInRefusal
      ? error.code
      : readIpcOperationFailure(error)?.code;
  return code !== undefined && MCP_SERVER_SECRETS_UNAVAILABLE_CODES.has(code);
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

function withNormalizedCreatedAt(
  index: McpServersIndexFile,
): McpServersIndexFile {
  const servers = index.servers.map((entry): McpServerIndexEntry => {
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

async function loadDeviceMcpServerIndex(
  windowCall: boolean,
): Promise<McpServersIndexFile> {
  const { value } = await loadMcpServerIndexInDaemon(
    async () => ({ index: await readIndexReadOnly(), backfilled: false }),
    { windowCall },
  );
  if (value.backfilled) await notifyConfigIndexChanged();
  return value.index;
}

export async function readMcpServersIndexForPresentation(): Promise<McpServersIndexFile> {
  const read = await readMcpServerIndexFromDaemon();
  if (read.backfilled) await notifyInstalledItemsOfIndexChange();
  return withAccountMcpInventory(read.index);
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function encodeMcpMessage(message: Record<string, unknown>): string {
  return `${JSON.stringify(message)}\n`;
}

interface ParsedMcpMessages {
  messages: { message: Record<string, unknown>; bytes: number }[];
  remaining: Buffer;
}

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
    } catch {}
  }
  return { messages, remaining };
}

interface ResolvedTestDefinition {
  baseDefinition: McpServerDefinitionData;
  definition: McpServerDefinitionData;
  envVars: Record<string, string>;
  config?: McpServerConfigData;
  file: McpServerFile;
  vaultSlots: McpServerVaultSlots;
}

function requireLocalTestValues(resolved: ResolvedTestDefinition): void {
  requireMcpServerFileValues(resolved.file, resolved.vaultSlots);
}

async function resolveDefinitionForTest(
  serverId: string,
  configId?: string,
): Promise<ResolvedTestDefinition> {
  const { file, vaultSlots } =
    await configRepository.readServerMarked(serverId);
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
    return {
      baseDefinition: definition,
      definition,
      envVars: {},
      file,
      vaultSlots,
    };
  }
  return {
    baseDefinition: definition,
    definition: mergeConfigIntoDefinition(definition, config),
    envVars: config.envVars,
    config,
    file,
    vaultSlots,
  };
}

export async function resolveStandaloneHttpHandler(
  definition: Pick<McpServerDefinitionData, 'id' | 'httpAuthHandler'>,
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
    const marked = await configRepository.readServerForMutationMarked(serverId);
    if (!marked)
      throw new StoredSecretError(
        'stored_secret_unknown',
        'A saved secret changed or was removed. Reload and try again.',
      );
    const current = marked.file;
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
      server: await deviceMcpAccountMoveServer(
        serverId,
        current,
        marked.vaultSlots,
      ),
      destinationUrl: customUrl ?? '',
    });
  });
}

export function setInstalledMcpConfigEnabled(
  serverId: string,
  configId: string,
  enabled: boolean,
  validateCurrent?: () => Promise<void>,
): Promise<void> {
  if (!SAFE_ID_RE.test(serverId)) throw new Error('Invalid MCP server id.');
  return configRepository.withServerMutation(serverId, async () => {
    await validateCurrent?.();
    await setMcpConfigEnabledInDaemon(
      serverId,
      configId,
      enabled,
      validateCurrent ? { beforeSend: validateCurrent } : undefined,
    );
    await notifyConfigIndexChanged();
    await validateCurrent?.();
  });
}

interface RetireSteps {
  afterSource(
    this: void,
    planned: CatalogMcpServerLeafIdentity | null,
  ): Promise<void>;
}

async function removeDeviceServerOnDaemon(
  serverId: string,
  daemon: McpServerRemovalDaemon,
  local: McpServerRemovalLocalStep,
  options: McpOrdinaryRemovalOptions,
  retire?: RetireSteps,
): Promise<void> {
  const validateCurrent = async (): Promise<void> => {
    await options.validateCurrent?.();
  };
  const recheck = async (): Promise<void> => {
    try {
      await options.validateCurrent?.();
    } catch (error) {
      throw withNoEffects(error);
    }
  };
  let precondition: CatalogMcpServerDeletePrecondition;
  const expectedSource = options.expectedSource;
  if (expectedSource !== undefined) {
    precondition = { source: expectedSource };
    if (retire) await local(() => retire.afterSource(expectedSource));
  } else {
    await local(validateCurrent);
    const plan = await daemon.plan();
    await local(validateCurrent);
    if (retire) await local(() => retire.afterSource(plan.source));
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
  }
  await local(recheck);
  await daemon.delete(precondition);
  await local(() => publishMcpServerRemoved(serverId));
}

export async function uninstallInstalledDeviceMcpServer(
  id: string,
  options: McpOrdinaryRemovalOptions = {},
): Promise<void> {
  if (!id || !SAFE_ID_RE.test(id))
    throw new Error(`Invalid MCP server id: ${id}`);
  try {
    await configRepository.withServerMutation(id, () =>
      removeMcpServerInDaemon(
        id,
        (daemon, local) =>
          removeDeviceServerOnDaemon(id, daemon, local, options),
        {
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

export function confirmInstalledDeviceMcpServerAbsent(
  id: string,
): Promise<boolean> {
  if (!id || !SAFE_ID_RE.test(id))
    throw new Error(`Invalid MCP server id: ${id}`);
  return removalService().confirmAbsent(id);
}

export async function reconcileInstalledDeviceMcpServerAbsent(
  id: string,
  validateCurrent?: () => Promise<void>,
  options?: Pick<McpOrdinaryRemovalOptions, 'deleteScope'>,
): Promise<boolean> {
  if (!id || !SAFE_ID_RE.test(id))
    throw new Error(`Invalid MCP server id: ${id}`);
  const check = async (): Promise<void> => {
    await validateCurrent?.();
  };
  return removeMcpServerInDaemon<boolean>(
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
    {
      ...(validateCurrent ? { beforeSend: validateCurrent } : {}),
      ...(options?.deleteScope && { deleteScope: options.deleteScope }),
    },
  );
}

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

export async function testMcpServerConnection(
  serverId: string,
  configId?: string,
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
    if (handler === 'account')
      throw accountProbeReroutedRefusal(
        'core.catalog.mcpServer.connection.test',
      );
    requireLocalTestValues(resolved);
    const probe: McpInProcessProbe =
      handler === 'canopy' && config
        ? await inProcessProbeDefinition(def, baseDefinition, config)
        : { definition: def, signInUnknown: false };
    healthGeneration = getMcpServerHealthGeneration(serverId);
    const run = (
      definition: McpServerDefinitionData,
    ): ReturnType<typeof testHttpConnection> => {
      return testHttpConnection(
        serverId,
        config?.id ?? configId,
        definition,
        startTime,
      );
    };
    result = await run(probe.definition);
    refuseUnattachedAuthVerdict(probe, healthFromConnectionTest(result).status);
  } else {
    requireLocalTestValues(resolved);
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

type McpProbeRoute =
  | { readonly kind: 'main' | 'daemon' }
  | {
      readonly kind: 'account';
      readonly expectedCloudAccountId: string | undefined;
      readonly resolved: ResolvedTestDefinition;
    };

async function probeRoute(
  serverId: string,
  configId: string | undefined,
): Promise<McpProbeRoute> {
  try {
    const resolved = await resolveDefinitionForTest(serverId, configId);
    const handler =
      resolved.definition.type === 'http'
        ? await resolveStandaloneHttpHandler(resolved.baseDefinition)
        : undefined;
    if (resolved.definition.type !== 'http' || handler !== 'account')
      return { kind: 'daemon' };
    return {
      kind: 'account',
      expectedCloudAccountId: await readMainCloudAccountId(),
      resolved,
    };
  } catch (error) {
    if (isMcpServerReadRefusal(error)) throw error;
    return { kind: 'main' };
  }
}

async function testMcpServerConnectionOnDaemon(
  serverId: string,
  configId: string | undefined,
  route: Exclude<McpProbeRoute, { readonly kind: 'main' }>,
  options: McpServerProbeCallOptions,
): Promise<McpServerTestConnectionResult> {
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
    options,
  );
  if (accountProbeStale === true) return value;
  if (
    servedByDaemon &&
    recordMcpServerHealth(healthFromConnectionTest(value), healthGeneration)
  ) {
    notifyDesktopInventoryChanged(['mcp_servers']);
  }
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

async function refreshMcpServerTools(
  serverId: string,
  configId: string,
): Promise<void> {
  const route = await probeRoute(serverId, configId);
  if (route.kind === 'main') return;
  await testMcpServerConnectionOnDaemon(
    serverId,
    configId,
    route,
    route.kind === 'account'
      ? { account: { expectedCloudAccountId: route.expectedCloudAccountId } }
      : {},
  );
}

async function writeConnectionTestTools(
  serverId: string,
  result: McpServerTestConnectionResult,
  { baseDefinition, config, vaultSlots }: ResolvedTestDefinition,
  probedAccountConnection?: {
    readonly id: string;
    readonly revision: string;
  } | null,
): Promise<void> {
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
      () => readMcpOAuthTokenRevision(baseDefinition, config.id),
      vaultSlots,
    );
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
  } catch {}
}

async function deviceSignInStructure(
  serverId: string,
  configId: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const file = await configRepository.readServerForMutation(serverId);
  if (!file) return null;
  const { definition, configs } = file.server;
  const config = configs.find((entry) => entry.id === configId);
  if (
    config?.enabled !== true ||
    definition.type !== 'http' ||
    (await resolveStandaloneHttpHandler(
      definition,
      signal ? { signal } : undefined,
    )) !== 'canopy'
  )
    return null;
  return JSON.stringify([definition.updatedAt, config.updatedAt]);
}

function recordVerifiedHealth(
  serverId: string,
  configId: string,
  result: CatalogMcpServerConnectionVerifyResult,
  generation: number,
): void {
  if (result.status === 'failed' || result.checkedAt === undefined) return;
  if (
    result.status === 'ready' &&
    result.expiresAtMs !== undefined &&
    Date.now() >= result.expiresAtMs
  )
    return;
  if (
    recordMcpServerHealth(
      {
        serverId,
        configId,
        checkedAt: result.checkedAt,
        message:
          result.status === 'ready'
            ? 'Server is responding'
            : 'Sign-in is required',
        status: result.status === 'ready' ? 'healthy' : 'needs_auth',
      },
      generation,
    )
  )
    notifyDesktopInventoryChanged(['mcp_servers']);
}

function verificationResult(
  result: CatalogMcpServerConnectionVerifyResult,
): VerifyMcpOAuthConnectionResult {
  if (result.status === 'ready')
    return {
      status: 'ready',
      configurationRevision: result.configurationRevision,
      tools: [...result.tools],
      usedAuthorization: result.usedAuthorization,
      ...(result.expiresAtMs !== undefined && {
        expiresAtMs: result.expiresAtMs,
      }),
    };
  if (result.status === 'needs_auth')
    return {
      status: 'needs_auth',
      configurationRevision: result.configurationRevision,
      ...(result.rejectedOAuthTokenRevision !== undefined && {
        rejectedOAuthTokenRevision: result.rejectedOAuthTokenRevision,
      }),
    };
  return { status: 'failed' };
}

function signInStartError(error: unknown, configNotFound?: string): Error {
  if (!(error instanceof McpSignInRefusal))
    return error instanceof Error ? error : new Error(String(error));
  const C = CORE_INTEGRATION_MCP_OAUTH_ERROR_CODES;
  if (error.code === C.accountHandled)
    return new Error(MCP_ACCOUNT_RECONNECT_DETAIL);
  if (error.code === C.configNotFound)
    return new Error(configNotFound ?? error.message);
  if (error.code === C.verificationFailed)
    return new Error('Could not test the server connection.');
  if (error.kind === 'unavailable') return mcpSignInUnavailableError(error);
  return new Error(error.message);
}

export function registerMcpServerHandlers(
  getWindow: () => BrowserWindow | null,
): void {
  startMcpScopeAccountFills();
  setMcpSignInHostPorts({
    daemon: {
      start: startMcpSignInInDaemon,
      waitForCallback: waitForMcpSignInCallbackInDaemon,
      complete: completeMcpSignInInDaemon,
      cancel: cancelMcpSignInInDaemon,
    },
    openExternalGuarded,
  });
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
  setMcpOAuthFactsChangedListener(({ serverIds, resync }): void => {
    if (resync) clearAllMcpServerAuthHealthCache();
    else clearMcpServerAuthHealthCache([...serverIds]);
    sendToAllWindows(MCP_SERVER_CHANNELS.AUTH_CHANGED);
  });
  setMcpConnectionTestRoute(refreshMcpServerTools);
  setMcpOAuthSettledListener((event): void => {
    if (event.success && event.serverId && event.configId) {
      const serverId = event.serverId;
      const configId = event.configId;
      void refreshCodexSessionsAfterMcpOAuth({ serverId, configId });
      void resumeChatsAfterMcpOAuthSuccess({
        serverId,
        configId,
        getWindow,
      })
        .then((statuses): void => {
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
    .catch((): void => {});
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
  const noteAccountSignIn = (connection: AccountMcpConnection): void => {
    if (connection.status === 'CONNECTED') noteAccountMcpSignedIn(connection);
  };
  let reauthMarksAccountId = peekCanopyCloudAccountId();
  subscribeCanopyCloudAccountChanges((entry) => {
    const accountId = entry?.account?.id ?? null;
    if (accountId !== reauthMarksAccountId) dropAccountMcpReauthMarks();
    reauthMarksAccountId = accountId;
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
      } catch {}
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
      endpointUrl: urlPreservingText()
        .max(4096)
        .refine((url): boolean => new URL(url).protocol === 'https:')
        .optional(),
    }),
    z.object({
      kind: z.literal('custom'),
      customUrl: urlPreservingText()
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
      if ('connection' in result) noteAccountSignIn(result.connection);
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
      const result = await accountResult((): Promise<AccountMcpConnection> =>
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
      if (input.bearerToken !== undefined && !('error' in result))
        noteAccountSignIn(result);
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
      const assertCanRemove = remoteBridgeRemovalCheck(event.sender);
      assertCanRemove?.();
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
          () =>
            removeAccountMcpConnection(
              id,
              parsed,
              asyncRemovalCheck(assertCanRemove),
            ),
        );
      } finally {
        accountChanged();
      }
    },
  );
  registerIpcHandler(
    MCP_SERVER_CHANNELS.REWRITE_REFS,
    async (event, raw: unknown): Promise<RewriteMcpServerRefsResponse> => {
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
  const { claimId: scopeUuid, scopeKey: scopeKeySchema } =
    McpScopeFillSchema.shape;
  const scopeServerKey = z.string().min(1).max(256);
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
      await excludeMcpScopeClaimProjects({
        ...parsed,
        projects: parsed.projects.map(({ projectId, storedFill }) => ({
          projectId,
          storedFill,
        })),
      });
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
      const result = await accountResult((): Promise<AccountMcpConnection> =>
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
      if (!('error' in result)) noteAccountSignIn(result);
      accountChanged();
      return result;
    },
  );

  registerIpcHandler(
    MCP_SERVER_CHANNELS.LOAD_INDEX,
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
      const result = configRepository.withServerMutation(
        parsed.serverId,
        async () => {
          if (harnessInstallReceipt === undefined) return install();
          const scope = captureHarnessSaveScope();
          const assertCurrent = (): void => {
            if (!scope?.isCurrent())
              throw new Error('The account changed. Reopen this connection.');
          };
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
      const target = providerConnectorSettingsUrl(request);
      if (target !== null) await openExternalGuarded(target);
    },
  );

  registerIpcHandler(
    MCP_SERVER_CHANNELS.SIGN_IN_CLAUDE_CODE_SERVER,
    async (event, request: unknown) => {
      assertLocalOAuthCaller(event);
      return runClaudeCodeSignInForWindow(
        event.sender,
        CoreIntegrationMcpOAuthClaudeCodeSignInRunParamsSchema.parse(request),
      );
    },
  );
  registerIpcHandler(
    MCP_SERVER_CHANNELS.CANCEL_CLAUDE_CODE_SIGN_IN,
    async (event, signInId: unknown) => {
      assertLocalOAuthCaller(event);
      const parsed =
        CoreIntegrationMcpOAuthClaudeCodeSignInCancelParamsSchema.parse({
          signInId,
        });
      await cancelClaudeCodeMcpSignInInDaemon(parsed.signInId);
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

  registerIpcHandler(MCP_SERVER_CHANNELS.LIST_STATUS, async () => {
    const statuses = await listMcpServerStatuses();
    for (const entry of statuses) {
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
    return statuses;
  });

  registerIpcHandler(
    MCP_SERVER_CHANNELS.LIST_ACCOUNT_CONNECTIONS,
    async (event): Promise<AccountMcpConnectionSummary[]> => {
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
      await listAccountMcpConnections().catch(() => undefined);
      if (peekCanopyCloudAccountId() !== account)
        throw new AccountMcpConnectionError('account-changed');
      return connections;
    },
  );

  registerIpcHandler(
    MCP_SERVER_CHANNELS.LOAD_SERVER,
    async (event, id: string): Promise<McpServerFileView> => {
      if (!id || !SAFE_ID_RE.test(id)) {
        throw new Error(`Invalid MCP server id: ${id}`);
      }
      const { value } = await loadMcpServerInDaemon(
        id,
        async () => {
          const { file, vaultSlots } =
            await configRepository.readServerMarked(id);
          return projectMcpServerFile(file, vaultSlots);
        },
        { windowCall: isLocalWindowCall(event) },
      );
      return value;
    },
  );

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
      const projected = await saveMcpServerInDaemon(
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
        {
          serializeDaemonCall: (assignedId, fn) =>
            configRepository.withServerMutation(assignedId, fn),
          ...(!isUpdate
            ? {
                reconcileAfterSendFailure: (
                  assignedId: string,
                ): Promise<McpServerFileView | undefined> =>
                  configRepository.withServerMutation(assignedId, async () => {
                    const existing =
                      await configRepository.readServerForMutationMarked(
                        assignedId,
                      );
                    if (!existing) return undefined;
                    const index = await configRepository.readIndex();
                    if (
                      !index.servers.some((entry) => entry.id === assignedId)
                    ) {
                      return undefined;
                    }
                    return projectMcpServerFile(
                      existing.file,
                      existing.vaultSlots,
                    );
                  }),
              }
            : {}),
        },
      );
      const savedId = projected.server.definition.id;
      if (isUpdate) {
        await resyncMcpServerHarnessInstalls(harnessInstallDeps, savedId).catch(
          (error: unknown) => {
            logMainProcessWarn(
              '[mcp-harness-installs]',
              `Could not update the install record: ${error instanceof Error ? error.message : String(error)}`,
            );
          },
        );
      }
      await notifyConfigIndexChanged();
      const saved =
        scope?.isCurrent() &&
        scope.identity === requested?.harnessInstallAccountId
          ? await readServer(savedId).catch((): undefined => undefined)
          : undefined;
      const harnessInstallReceipt =
        saved &&
        scope?.isCurrent() &&
        scope.identity === requested?.harnessInstallAccountId
          ? scope.receipt(saved)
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
    async (_event, raw: unknown): Promise<ForceMcpRemovalWindowResult> => {
      const request = ForceMcpRemovalRequestSchema.parse(raw);
      try {
        return await forceMcpRemovalThroughCore(request);
      } catch (error) {
        const savesHeld =
          error instanceof CanopyOperationError
            ? readMcpRemovalSavesHeld(error.payload)
            : undefined;
        if (savesHeld === undefined) throw error;
        return {
          serverId: request.serverId,
          status: 'refused',
          custody: false,
          credentials: false,
          index: 'pending',
          savesHeld,
        };
      }
    },
  );

  registerIpcHandler(
    MCP_SERVER_CHANNELS.DELETE_SERVER,
    async (event, id: string) => {
      const assertCanRemove = remoteBridgeRemovalCheck(event.sender);
      assertCanRemove?.();
      if (!id || !SAFE_ID_RE.test(id)) {
        throw new Error(`Invalid MCP server id: ${id}`);
      }
      await deleteDeviceMcpServerAndOAuthTokens(
        id,
        asyncRemovalCheck(assertCanRemove),
      );
    },
  );

  const probeOptions = (
    event: IpcMainInvokeEvent,
    route: McpProbeRoute,
  ): McpServerProbeCallOptions => ({
    windowCall: isLocalWindowCall(event),
    ...(route.kind === 'account'
      ? { account: { expectedCloudAccountId: route.expectedCloudAccountId } }
      : {}),
  });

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
          if (handler === 'account')
            throw accountProbeReroutedRefusal(
              'core.catalog.mcpServer.health.check',
            );
          requireLocalTestValues(resolved);
          const probe: McpInProcessProbe =
            handler === 'canopy' && config
              ? await inProcessProbeDefinition(def, baseDefinition, config)
              : { definition: def, signInUnknown: false };
          healthGeneration = getMcpServerHealthGeneration(serverId);
          result = await checkHttpHealth(
            serverId,
            config?.id ?? configId,
            probe.definition,
            startTime,
          );
          refuseUnattachedAuthVerdict(probe, result.status);
        } else {
          healthGeneration = getMcpServerHealthGeneration(serverId);
          result = await checkCommandHealth(serverId, configId, def, startTime);
        }
        recordMcpServerHealth(result, healthGeneration);
        return result;
      };

      const check = async (): Promise<McpServerHealthCheckResult> => {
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
      };
      try {
        return await check();
      } catch (error) {
        if (!isMcpServerSecretsRefusal(error)) throw error;
        return {
          serverId,
          ...(configId ? { configId } : {}),
          status: 'unhealthy',
          message: MCP_SERVER_PROBE_SECRETS_UNAVAILABLE_REPAIR,
          checkedAt: new Date().toISOString(),
        };
      }
    },
  );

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
        return testMcpServerConnectionOnDaemon(
          serverId,
          configId,
          route,
          probeOptions(event, route),
        );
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
        if (
          (await deviceSignInStructure(
            target.serverId,
            target.configId,
            verification.signal,
          )) === null ||
          !scopeIsCurrent()
        )
          return { status: 'failed' };
        await waitForFirstMcpOAuthSeedAttempt(verification.signal);
        if (!scopeIsCurrent()) return { status: 'failed' };
        const healthGeneration = getMcpServerHealthGeneration(target.serverId);
        const result = await verifyMcpConnectionInDaemon(
          target.serverId,
          target.configId,
          target.configurationRevision,
          verification.signal,
        );
        if (!scopeIsCurrent()) return { status: 'failed' };
        recordVerifiedHealth(
          target.serverId,
          target.configId,
          result,
          healthGeneration,
        );
        return verificationResult(result);
      } catch (error) {
        return isMcpServerSecretsRefusal(error)
          ? { status: 'unavailable' }
          : { status: 'failed' };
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
        return discoverAccountMcpToolsInDaemon(
          connection.id,
          await readMainCloudAccountId(),
          { windowCall: isLocalWindowCall(event) },
        );
      }
      validateId(serverId, 'MCP server id');
      if (configId) validateId(configId, 'MCP server config id');
      const { file, vaultSlots } =
        await configRepository.readServerMarked(serverId);
      const config = configId
        ? file.server.configs.find((entry) => entry.id === configId)
        : (file.server.configs.find((entry) => entry.enabled) ??
          file.server.configs[0]);
      if (configId && !config) {
        throw new Error(`Config ${configId} not found on server ${serverId}`);
      }
      if (!config) return null;
      const indexEntry = await readMcpAccountIndexEntry(serverId);
      const preferences = await readPreferencesFile();
      const effectiveHandler = getMcpHttpAuthDefault(
        file.server.definition,
        indexEntry,
        preferences.mcpHttpAuthDefaultHandler ?? DEFAULT_MCP_HTTP_AUTH_HANDLER,
      );
      let oauthRevision: string;
      try {
        oauthRevision = await readMcpOAuthToolsCacheRevision(
          file.server.definition,
          config,
          effectiveHandler,
          vaultSlots,
        );
      } catch (error) {
        if (error instanceof McpOAuthFactsUnavailableError) return null;
        throw error;
      }
      if (effectiveHandler === 'account') {
        return getMcpToolsCacheEntry(
          serverId,
          config.id,
          await mcpToolsSourceFingerprint(
            file.server.definition,
            config,
            oauthRevision,
            vaultSlots,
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
              vaultSlots,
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

  const startSignIn = async (
    event: IpcMainInvokeEvent,
    request: StartMcpOAuthLoginRequest,
    input: Pick<StartMcpSignInInput, 'params' | 'idempotencyKey' | 'keyed'>,
    remote: McpRemoteSignInTarget | undefined,
  ): Promise<StartMcpOAuthLoginResponse> => {
    const { response, server, probe } = await getMcpOAuthCoordinator().start({
      ...input,
      ...(request.browser !== undefined && { browser: request.browser }),
      presenterWebContentsId: event.sender.id,
      ...(remote && { remote }),
    });
    if (probe) recordMcpHttpOAuthRequirement(probe.cacheKey, probe.requirement);
    if (response.status === 'completed') {
      input.keyed?.attempt.assertStarting();
      await refreshCodexSessionsAfterMcpOAuth(server);
    }
    return response;
  };

  const startStandalone = async (
    event: IpcMainInvokeEvent,
    request: StartMcpOAuthLoginRequest,
    keyed?: McpSignInKeyedStart & {
      readonly attemptId: string;
      readonly configurationRevision: string;
      readonly startDeadlineMs: number;
    },
  ): Promise<StartMcpOAuthLoginResponse> => {
    if (!request.serverId || !SAFE_ID_RE.test(request.serverId)) {
      throw new Error(`Invalid MCP server id: ${request.serverId}`);
    }
    if (!request.configId || !SAFE_ID_RE.test(request.configId)) {
      throw new Error(`Invalid MCP server config id: ${request.configId}`);
    }
    const { serverId, configId } = request;
    const remote = keyed ? undefined : remoteOAuthSignIn(event, request);
    keyed?.attempt.assertStarting();
    const proxyPort = await mcpOAuthCallbackPort(remote !== undefined);
    keyed?.attempt.assertStarting();
    const subject = { kind: 'device' as const, serverId, configId };
    const params: CoreIntegrationMcpOAuthSignInStartParams = keyed
      ? {
          subject,
          proxyPort,
          keyed: { configurationRevision: keyed.configurationRevision },
          startDeadlineMs: keyed.startDeadlineMs,
          ...(request.rejectedOAuthTokenRevision !== undefined && {
            rejectedOAuthTokenRevision: request.rejectedOAuthTokenRevision,
          }),
        }
      : {
          subject,
          proxyPort,
          ...(request.force !== undefined && { force: request.force }),
        };
    return startSignIn(
      event,
      request,
      {
        params,
        idempotencyKey: keyed?.attemptId ?? randomUUID(),
        ...(keyed && {
          keyed: {
            attempt: keyed.attempt,
            configurationIsCurrent: (): Promise<boolean> =>
              keyed.configurationIsCurrent(),
          },
        }),
      },
      remote,
    ).catch((error: unknown) => {
      throw signInStartError(
        error,
        `Config ${configId} not found on server ${serverId}`,
      );
    });
  };

  const startPlugin = async (
    event: IpcMainInvokeEvent,
    request: StartMcpOAuthLoginRequest,
    plugin: StartMcpOAuthPluginTarget,
  ): Promise<StartMcpOAuthLoginResponse> => {
    const remote = remoteOAuthSignIn(event, request);
    validatePluginOAuthTarget(plugin);
    const { marketplaceId, pluginName, serverName, provider } = plugin;
    const proxyPort = await mcpOAuthCallbackPort(remote !== undefined);
    return startSignIn(
      event,
      request,
      {
        params: {
          subject: {
            kind: 'plugin',
            marketplaceId,
            pluginName,
            serverName,
            ...(provider !== undefined && { provider }),
          },
          proxyPort,
          ...(request.force !== undefined && { force: request.force }),
        },
        idempotencyKey: randomUUID(),
      },
      remote,
    ).catch((error: unknown) => {
      throw signInStartError(error);
    });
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
          const { serverId, configId } = keyed.data;
          validateId(serverId, 'MCP server id');
          validateId(configId, 'MCP server config id');
          const documentId = deviceDocumentId(event);
          const isCurrent = await deviceScope(
            event,
            keyed.data.expectedAccountId,
          );
          const configurationIsCurrent = (): Promise<boolean> =>
            isMcpSignInConfigurationCurrentInDaemon(
              serverId,
              configId,
              keyed.data.configurationRevision,
            );
          return await attempts.start(
            documentId,
            keyed.data,
            () => documentIds.get(event.sender) === documentId && isCurrent(),
            (attempt) =>
              startStandalone(event, keyed.data, {
                attempt,
                attemptId: keyed.data.attemptId,
                configurationRevision: keyed.data.configurationRevision,
                startDeadlineMs: keyed.data.startDeadlineMs,
                configurationIsCurrent,
              }).catch((error: unknown) => {
                if (isMcpServerSecretsRefusal(error))
                  return { status: 'unavailable' as const };
                throw error;
              }),
            configurationIsCurrent,
          );
        } catch (error) {
          return isMcpServerSecretsRefusal(error)
            ? { status: 'unavailable' }
            : { status: 'failed' };
        }
      }
      if (
        request.startDeadlineMs !== undefined ||
        request.configurationRevision !== undefined ||
        request.rejectedOAuthTokenRevision !== undefined ||
        request.expectedAccountId !== undefined
      )
        throw new Error('A sign-in attempt is required.');
      if (request.plugin) return startPlugin(event, request, request.plugin);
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
      try {
        await clearMcpOAuthTokenInDaemon(request.serverId, request.configId);
      } catch (error) {
        throw error instanceof McpSignInRefusal && error.kind === 'unavailable'
          ? mcpSignInUnavailableError(error)
          : error;
      } finally {
        revokeMcpOAuthCredentialScope(request.serverId, request.configId);
      }
    },
  );
}

import { randomUUID } from 'node:crypto';
import {
  CanopyClientError,
  type CanopyClientStreamHandle,
  type CanopyManifestKind,
} from '@canopy/core-client';
import { isCanopyInvalidResult } from '@canopy/core-client/outcome';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  DAEMON_LEASE_FENCED_MESSAGES,
  DAEMON_LEASE_REQUIRED_MESSAGE,
} from '@canopy/core-runtime/runtime/errors';
import {
  CATALOG_GRANTS,
  CORE_CATALOG_MCP_SERVER_DELETE_OWNER_FENCE_REVISION,
  CORE_CATALOG_MCP_SERVER_DELETE_REVISION,
  CORE_CATALOG_MCP_SERVER_STATUS_ACCOUNT_REVISION,
  CORE_CATALOG_MCP_SERVER_STORED_VALUES_REVISION,
  CatalogMcpServerSaveParamsSchema,
  CORE_INTEGRATION_MCP_OAUTH_CLAUDE_SETTINGS_REVISION,
  CORE_INTEGRATION_MCP_OAUTH_ERROR_CODES,
  CORE_INTEGRATION_MCP_OAUTH_GRANT,
  CORE_INTEGRATION_MCP_OAUTH_CALLBACK_LISTENER_REVISION,
  CORE_INTEGRATION_MCP_OAUTH_SCHEMA_REVISIONS,
  CoreIntegrationMcpOAuthEnvironmentRequiredSchema,
  CoreWorkspaceContextInstanceSnapshotSchema,
  McpServerDetectedSelectionsSchema,
  SAFE_MCP_SERVER_ID_PATTERN,
  VAULT_EXECUTION_READ_GRANT,
  mcpServerStatusAuthStatusV1,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CatalogMcpServerAccountToolsDiscoverResult,
  type CatalogMcpServerConfigSetEnabledResult,
  type CatalogMcpServerConnectionVerifyResult,
  type CoreIntegrationMcpOAuthSignInCallbackWaitResult,
  type CoreIntegrationMcpOAuthSignInCompleteParams,
  type CoreIntegrationMcpOAuthSignInCompleteResult,
  type CoreIntegrationMcpOAuthClaudeCodeSignInRunParams,
  type CoreIntegrationMcpOAuthClaudeCodeSignInRunResult,
  type CoreIntegrationMcpOAuthSignInStartParams,
  type CoreIntegrationMcpOAuthSignInStartResult,
  type CoreIntegrationMcpOAuthEvent,
  type CoreIntegrationMcpOAuthStatusFacts,
  type CatalogMcpServerDeletePlanResult,
  type CatalogMcpServerRefsRewriteParams,
  type CatalogMcpServerDeletePrecondition,
  type CatalogMcpServerDeleteScopeFence,
  type CatalogMcpServerDetectedListResult,
  type CatalogMcpServerDetectedSelections,
  type CatalogMcpServerFileView,
  type CatalogMcpServerHealthCheckResult,
  type CatalogMcpServerIndexEntry,
  type CatalogMcpServerIndexListResult,
  type CatalogMcpServerIndexRoutingRow,
  type CatalogMcpServerIndexState,
  type CatalogMcpServerLeafIdentity,
  type CatalogMcpServerSaveParams,
  type CatalogMcpServerStatusListEntry,
  type CatalogMcpServerTestConnectionResult,
  type CatalogMcpServerToolsCacheEntry,
  type CatalogMcpServerTransportDigestGetResult,
  type McpAccountReauthReport,
  type VaultMcpOAuthSubject,
} from '@canopy/protocol/canopy-core';
import type {
  McpServerFileView,
  McpServerHealthCheckResult,
  McpServerIndexEntry,
  McpServerStatusEntry,
  McpServerTestConnectionResult,
  McpServerToolsCacheEntry,
  McpServersIndexFile,
  ListDetectedMcpServersResponse,
} from '@canopy/execution-engine/types/mcp-servers';
import type { SecureStorageFailure } from '@canopy/execution-engine/types/secure-storage';
import { ACCOUNT_MCP_SIGN_IN_MESSAGE } from '@canopy/protocol/mcp-servers';
import type { BackgroundServiceUnreachableReason } from '@canopy/desktop-shared/lib/background-service-status';
import {
  daemonUnreachableReason,
  isElectronDaemonPreForwardRefusal,
  isElectronDaemonRefusal,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import {
  DAEMON_DOMAIN_IDS,
  getDaemonDomainRoute,
} from '../canopy-runtime/electron-daemon-runtime-client';
import type { CloudAccountDaemonRoute } from '../canopy-cloud/daemon-account-provisioning';
import {
  McpDeleteScopeChangedError,
  McpOrdinaryRemovalError,
  removalChangedNothing,
  withNoEffects,
  type McpDeleteScope,
} from '../mcp/config-removal-service';
import {
  McpConfigNotFoundError,
  McpConfigStateError,
  McpCuratedTransitionError,
  type McpConfigDocument,
  type McpConfigUnusableState,
} from '../mcp/config-repository-format';
import { notifyDesktopInventoryChanged } from '../services/desktop-inventory-sync-signals';
import {
  daemonNotOfferedError,
  daemonOutageError,
  daemonUnconfirmedWriteError,
} from './daemon-mcp-curated-route';
import { StoredSecretError } from './stored-secrets';
import { logMainProcessWarn } from './main-process-logging';
import { getDataDir, isSameDataRoot } from './paths';
import { getSecureStorageFailure } from './secure-storage-policy';

export const DAEMON_MCP_SERVER_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export const DAEMON_MCP_SERVER_WRITE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export const DAEMON_MCP_SERVER_PROBE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

type McpServerPlatforms = Readonly<Record<PlatformOperatingSystem, boolean>>;

function routes(platforms: McpServerPlatforms): boolean {
  const platform = hostPlatform();
  return platform !== null && platforms[platform] === true;
}

function isPlatformSelected(platforms: McpServerPlatforms): boolean {
  return routes(platforms) && !getElectronDaemonHealth().isLatched();
}

export type McpServerFallbackCode =
  | 'data_root_mismatch'
  | 'daemon_unreachable'
  | 'daemon_declined';

function noteFallback(
  operation: string,
  code: McpServerFallbackCode,
  reason: string,
): void {
  logMainProcessWarn(
    UNANSWERED_AS_UNCONFIRMED.has(operation)
      ? 'MCP server write not served by the daemon'
      : 'MCP server operation ran in process',
    { operation, code, reason },
  );
}

const outage = daemonOutageError;

const unconfirmedWrites = new WeakSet<object>();

function unconfirmedWrite(): CanopyOperationError {
  const error = daemonUnconfirmedWriteError();
  unconfirmedWrites.add(error);
  return error;
}

function droppedBeforeConfirming(operation: string): Error {
  const error = new Error(
    `Core daemon connection dropped before confirming ${operation}; reload and retry.`,
  );
  unconfirmedWrites.add(error);
  return error;
}

export function isUnconfirmedMcpServerWrite(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && unconfirmedWrites.has(error)
  );
}

const owner = new AbortController();

export type McpServerInProcessReason =
  | 'platform'
  | 'unreachable'
  | 'data_root'
  | 'not_advertised'
  | 'declined_lease'
  | 'declined_capability'
  | 'declined_permission';

function isOutageReason(reason: McpServerInProcessReason): boolean {
  return (
    reason === 'data_root' ||
    reason === 'declined_lease' ||
    reason === 'unreachable'
  );
}

class InProcess {
  constructor(readonly reason: McpServerInProcessReason) {}
}

type McpServerRouteGrant = CanopyCallerDescriptor['grants'][number];

type SessionRequirements = Readonly<Record<string, number>>;

function offersRequired(
  session: ElectronDaemonClient,
  requirements: SessionRequirements,
): boolean {
  return Object.entries(requirements).every(
    ([required, revision]) =>
      session.manifest.has('operations', required) &&
      (session.manifest.schemaRevisions?.get(required) ?? 1) >= revision,
  );
}

class ReadDeadlinePassed extends Error {}

function untilDeadline<T>(
  acquire: () => Promise<T>,
  deadline: AbortSignal | undefined,
  onLateFailure: (error: unknown) => void,
): Promise<T> {
  if (!deadline) return acquire();
  if (deadline.aborted) return Promise.reject(new ReadDeadlinePassed());
  const acquiring = acquire();
  let lost = false;
  let onAbort = (): void => undefined;
  const passed = new Promise<never>((_resolve, reject) => {
    onAbort = (): void => {
      lost = true;
      reject(new ReadDeadlinePassed());
    };
    deadline.addEventListener('abort', onAbort, { once: true });
  });
  void acquiring.catch((error: unknown) => {
    if (lost) onLateFailure(error);
  });
  return Promise.race([acquiring, passed]).finally(() =>
    deadline.removeEventListener('abort', onAbort),
  );
}

async function acquireSession(
  operation: string,
  grants: readonly McpServerRouteGrant[],
  requirements?: SessionRequirements,
  alsoRequires?: string,
  kind: CanopyManifestKind = 'operations',
): Promise<ElectronDaemonClient | InProcess> {
  getElectronDaemonHealth().setConsumerEnabled('mcp_servers', true);
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
    noteFallback(operation, 'data_root_mismatch', 'another data folder');
    return new InProcess('data_root');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:mcp-servers',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [...grants],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  if (
    !session.manifest.has(kind, operation) ||
    (requirements !== undefined && !offersRequired(session, requirements))
  ) {
    noteFallback(operation, 'daemon_declined', 'operation_not_advertised');
    return new InProcess('not_advertised');
  }
  if (
    alsoRequires !== undefined &&
    !session.manifest.has('operations', alsoRequires)
  ) {
    noteFallback(operation, 'daemon_declined', 'marker_not_advertised');
    return new InProcess('not_advertised');
  }
  return session;
}

class McpLocalStepError extends Error {
  constructor(readonly failure: unknown) {
    super('MCP server flow step failed.');
    this.name = 'McpLocalStepError';
  }
}

class McpSessionClosedBeforeSend extends Error {
  constructor() {
    super('MCP server daemon session closed before the send.');
    this.name = 'McpSessionClosedBeforeSend';
  }
}

class McpReadReplyLost extends Error {
  constructor(readonly reason: BackgroundServiceUnreachableReason) {
    super('MCP server removal read reply was lost.');
    this.name = 'McpReadReplyLost';
  }
}

function sendOnOpenSession<R>(
  session: ElectronDaemonClient,
  send: () => Promise<R>,
): Promise<R> {
  if (session.signal.aborted && !owner.signal.aborted)
    throw new McpSessionClosedBeforeSend();
  return send();
}

async function localStep<R>(step: () => Promise<R>): Promise<R> {
  try {
    return await step();
  } catch (error) {
    throw new McpLocalStepError(error);
  }
}

function payloadOf(error: unknown): CanopyErrorPayload | undefined {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : undefined;
}

function scopeChangedError(): McpDeleteScopeChangedError {
  return classifyError(
    new McpDeleteScopeChangedError(),
    'external.state_changed',
  );
}

function isScopeChangedRefusal(error: unknown): boolean {
  const payload = payloadOf(error);
  const details = payload?.details;
  return (
    payload?.kind === 'failed_precondition' &&
    typeof details === 'object' &&
    details !== null &&
    !Array.isArray(details) &&
    details.code === 'scope_changed'
  );
}

function declinedFallbackReason(
  error: unknown,
): 'capability_unavailable' | 'permission_denied' | 'lease_not_found' | null {
  const payload = payloadOf(error);
  if (!payload) return null;
  if (payload.kind === 'capability_unavailable') return payload.kind;
  if (payload.kind === 'permission_denied') return payload.kind;
  if (payload.message === DAEMON_LEASE_REQUIRED_MESSAGE) {
    return 'lease_not_found';
  }
  return null;
}

const DECLINED_REASONS = {
  capability_unavailable: 'declined_capability',
  permission_denied: 'declined_permission',
  lease_not_found: 'declined_lease',
} as const satisfies Record<string, McpServerInProcessReason>;

const LEASE_FENCED = new Set<string>(
  Object.values(DAEMON_LEASE_FENCED_MESSAGES),
);

function unansweredWrite(error: unknown): boolean {
  const payload = payloadOf(error);
  if (!payload || payload.code !== undefined) return false;
  if (declinedFallbackReason(error) !== null) return false;
  return (
    LEASE_FENCED.has(payload.message) ||
    payload.kind === 'internal' ||
    payload.kind === 'unavailable' ||
    payload.kind === 'cancelled' ||
    payload.kind === 'deadline_exceeded'
  );
}

const UNANSWERED_AS_UNCONFIRMED = new Set<string>([
  'core.catalog.mcpServer.save',
  'core.catalog.mcpServer.delete',
  'core.catalog.mcpServer.refs.rewriteScope',
  'core.catalog.mcpServer.config.setEnabled',
]);

function afterSend(
  session: ElectronDaemonClient,
  error: unknown,
): {
  readonly error: unknown;
  readonly unreachable: BackgroundServiceUnreachableReason | null;
} {
  const wrapped =
    session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  return { error: wrapped, unreachable: daemonUnreachableReason(wrapped) };
}

function noteUnreachable(
  operation: string,
  reason: BackgroundServiceUnreachableReason,
): void {
  getElectronDaemonHealth().noteFallback('mcp_servers', reason);
  noteFallback(operation, 'daemon_unreachable', reason);
}

function heldForRecovery(grants: readonly McpServerRouteGrant[]): boolean {
  return (
    grants === WRITE_GRANTS &&
    getElectronDaemonHealth().getHold() === 'recovery'
  );
}

function refusesInProcess(
  grants: readonly McpServerRouteGrant[],
  options?: McpServerCallOptions,
): boolean {
  return options?.windowCall === true || heldForRecovery(grants);
}

function notForwarded(error: unknown): boolean {
  return (
    error instanceof McpSessionClosedBeforeSend ||
    isElectronDaemonPreForwardRefusal(error)
  );
}

function fallsBackBeforeSend(
  operation: string,
  grants: readonly McpServerRouteGrant[],
  options: McpServerCallOptions | undefined,
  error: unknown,
  reason: BackgroundServiceUnreachableReason | null,
): boolean {
  if (reason !== null) {
    noteUnreachable(operation, reason);
    if (refusesInProcess(grants, options)) throw outage();
    return true;
  }
  if (
    heldForRecovery(grants) &&
    (isElectronDaemonRefusal(error) || isElectronDaemonPreForwardRefusal(error))
  )
    throw outage();
  return false;
}

const UNUSABLE_STATES: readonly McpConfigUnusableState[] = [
  'malformed',
  'unsupported',
  'unreadable',
  'orphaned',
];

function unusableStateOf(details: unknown): {
  readonly document: McpConfigDocument;
  readonly state: McpConfigUnusableState;
} | null {
  if (typeof details !== 'object' || details === null) return null;
  const document =
    'document' in details &&
    (details.document === 'index' || details.document === 'server')
      ? details.document
      : null;
  const state =
    'state' in details
      ? UNUSABLE_STATES.find((candidate) => candidate === details.state)
      : undefined;
  return document !== null && state !== undefined ? { document, state } : null;
}

function translateDomainError(operation: string, error: unknown): unknown {
  const payload = payloadOf(error);
  if (!payload) return error;
  if (payload.code === MCP_ACCOUNT_SIGN_IN_REQUIRED_CODE) return error;
  if (payload.code === 'core.catalog.mcpServer.serverSecretsUnavailable')
    return error;
  if (payload.code === 'core.catalog.mcpServer.storedSecretUnknown') {
    return new StoredSecretError('stored_secret_unknown', payload.message);
  }
  if (
    payload.code === 'core.catalog.mcpServer.storedSecretDestinationChanged'
  ) {
    return new StoredSecretError(
      'stored_secret_destination_changed',
      payload.message,
    );
  }
  if (payload.code === 'core.catalog.mcpServer.curatedTransitionRefused') {
    return new McpCuratedTransitionError();
  }
  if (payload.code === 'core.catalog.mcpServer.notFound') {
    return new McpConfigNotFoundError('server');
  }
  if (payload.code === 'core.catalog.mcpServer.configNotFound') {
    return new McpConfigNotFoundError('config');
  }
  if (payload.code === 'core.catalog.mcpServer.stateUnusable') {
    const unusable = unusableStateOf(payload.details);
    if (unusable !== null)
      return new McpConfigStateError(
        unusable.document,
        unusable.state,
        payload.message,
      );
  }
  if (payload.code === 'core.catalog.mcpServer.sourceChanged') {
    return new McpOrdinaryRemovalError('preflight', 'none', 'source_changed');
  }
  if (payload.code === 'core.catalog.mcpServer.indexWriteFailed') {
    return new McpOrdinaryRemovalError(
      'indexUpdate',
      'unknown',
      'publication_failed',
    );
  }
  if (payload.code === 'core.catalog.mcpServer.unlinkFailed') {
    return new McpOrdinaryRemovalError(
      'serverUnlink',
      'unknown',
      'publication_failed',
    );
  }
  if (
    (operation === 'core.catalog.mcpServer.delete' ||
      operation === 'core.catalog.mcpServer.delete.plan') &&
    payload.kind === 'failed_precondition'
  ) {
    return new McpOrdinaryRemovalError(
      'preflight',
      'none',
      'preflight_refused',
    );
  }
  return new Error(payload.message);
}

const MCP_OAUTH_PROBE_UNAVAILABLE_CODE =
  'core.catalog.mcpServer.oauthUnavailable';

export function mcpOAuthProbeUnavailableError(): CanopyOperationError {
  return classifyError(
    new CanopyOperationError({
      kind: 'unavailable',
      code: MCP_OAUTH_PROBE_UNAVAILABLE_CODE,
      message: 'MCP sign-in is temporarily unavailable. Try again shortly.',
      retry: { kind: 'same_request' },
    }),
    'external.service_unavailable',
  );
}

export const MCP_ACCOUNT_PROBE_MARKER_OPERATION =
  'core.catalog.mcpServer.accountTools.discover';

interface RunOnDaemonOptions<T> {
  readonly serializeDaemonCall?: (fn: () => Promise<T>) => Promise<T>;
  readonly beforeSend?: () => Promise<void>;
  readonly beforeTurn?: (session: ElectronDaemonClient) => Promise<void>;
  readonly reconcileAfterSendFailure?: () => Promise<T | undefined>;
  readonly windowCall?: boolean;
  readonly deadline?: AbortSignal;
  readonly requires?: SessionRequirements;
  readonly alsoRequires?: string;
  readonly kind?: CanopyManifestKind;
}

export interface McpServerCallOptions {
  readonly windowCall?: boolean;
}

type DaemonRoute<T> =
  | { readonly served: true; readonly value: T }
  | { readonly served: false; readonly reason: McpServerInProcessReason };

async function routeOnDaemon<T>(
  operation: string,
  grants: readonly McpServerRouteGrant[],
  platforms: McpServerPlatforms,
  call: (session: ElectronDaemonClient) => Promise<T>,
  options?: RunOnDaemonOptions<T>,
): Promise<DaemonRoute<T>> {
  if (!isPlatformSelected(platforms)) {
    if (options?.windowCall && routes(platforms)) {
      getElectronDaemonHealth().setConsumerEnabled('mcp_servers', true);
      throw outage();
    }
    return { served: false, reason: 'platform' };
  }
  let session: ElectronDaemonClient | InProcess;
  try {
    session = await untilDeadline(
      () =>
        acquireSession(
          operation,
          grants,
          options?.requires,
          options?.alsoRequires,
          options?.kind,
        ),
      options?.deadline,
      (late) => {
        const reason = daemonUnreachableReason(late);
        if (reason !== null) noteUnreachable(operation, reason);
      },
    );
  } catch (error) {
    if (error instanceof ReadDeadlinePassed) throw error;
    const reason = daemonUnreachableReason(error);
    if (fallsBackBeforeSend(operation, grants, options, error, reason))
      return { served: false, reason: 'unreachable' };
    throw error;
  }
  if (session instanceof InProcess) {
    return { served: false, reason: session.reason };
  }
  try {
    const beforeTurn = options?.beforeTurn;
    if (beforeTurn) await localStep(() => beforeTurn(session));
    const beforeSend = options?.beforeSend;
    const runCall = async (): Promise<T> => {
      if (beforeSend) await localStep(beforeSend);
      return sendOnOpenSession(session, () => call(session));
    };
    const value = options?.serializeDaemonCall
      ? await options.serializeDaemonCall(runCall)
      : await runCall();
    return { served: true, value };
  } catch (error) {
    if (error instanceof McpLocalStepError)
      throw removalChangedNothing(error)
        ? withNoEffects(error.failure)
        : error.failure;
    const { error: wrapped, unreachable } = afterSend(session, error);
    const reason =
      error instanceof McpReadReplyLost ? error.reason : unreachable;
    if (notForwarded(error) || error instanceof McpReadReplyLost) {
      if (fallsBackBeforeSend(operation, grants, options, error, reason))
        return { served: false, reason: 'unreachable' };
      throw translateDomainError(operation, wrapped);
    }
    if (reason !== null) {
      noteUnreachable(operation, reason);
      if (options?.reconcileAfterSendFailure) {
        const reconciled = await options.reconcileAfterSendFailure();
        if (reconciled !== undefined) {
          return { served: true, value: reconciled };
        }
      }
      if (options?.windowCall) {
        throw grants === WRITE_GRANTS ? unconfirmedWrite() : outage();
      }
      if (grants === WRITE_GRANTS) throw droppedBeforeConfirming(operation);
      return { served: false, reason: 'unreachable' };
    }
    const declined = declinedFallbackReason(wrapped);
    if (declined !== null) {
      noteFallback(operation, 'daemon_declined', declined);
      return { served: false, reason: DECLINED_REASONS[declined] };
    }
    if (UNANSWERED_AS_UNCONFIRMED.has(operation) && unansweredWrite(wrapped))
      throw unconfirmedWrite();
    throw translateDomainError(operation, wrapped);
  }
}

async function runOnDaemon<T>(
  operation: string,
  grants: readonly McpServerRouteGrant[],
  platforms: McpServerPlatforms,
  call: (session: ElectronDaemonClient) => Promise<T>,
  inProcess: () => Promise<T>,
  options?: RunOnDaemonOptions<T>,
): Promise<{ readonly value: T; readonly servedByDaemon: boolean }> {
  const route = await routeOnDaemon(
    operation,
    grants,
    platforms,
    call,
    options,
  );
  if (route.served) return { value: route.value, servedByDaemon: true };
  admitInProcess(grants);
  return { value: await inProcess(), servedByDaemon: false };
}

function admitInProcess(grants: readonly McpServerRouteGrant[]): void {
  if (heldForRecovery(grants)) throw outage();
}

function writeRefusal(
  operation: string,
  reason: McpServerInProcessReason,
): CanopyOperationError {
  logMainProcessWarn('MCP server write refused', { operation, reason });
  return isOutageReason(reason) || heldForRecovery(WRITE_GRANTS)
    ? daemonOutageError()
    : classifyError(
        daemonNotOfferedError(),
        'external.background_service_unavailable',
      );
}

function servedWrite<T>(operation: string, route: DaemonRoute<T>): T {
  if (!route.served) throw writeRefusal(operation, route.reason);
  return route.value;
}

const READ_GRANTS = [CATALOG_GRANTS.read] as const;
const WRITE_GRANTS = [CATALOG_GRANTS.read, CATALOG_GRANTS.write] as const;
const ACCOUNT_DISCOVER_GRANTS = [CATALOG_GRANTS.mcpAccountRead] as const;
const TRANSPORT_DIGEST_GRANTS = [CATALOG_GRANTS.write] as const;

const MCP_SIGN_IN_GRANTS = [CORE_INTEGRATION_MCP_OAUTH_GRANT] as const;
const MCP_VERIFY_GRANTS = [
  CATALOG_GRANTS.write,
  CORE_INTEGRATION_MCP_OAUTH_GRANT,
] as const;
const MCP_SIGN_IN_REFUSAL_CODES: ReadonlySet<string> = new Set([
  ...Object.values(CORE_INTEGRATION_MCP_OAUTH_ERROR_CODES),
  'core.catalog.mcpServer.oauthUnavailable',
  'core.catalog.mcpServer.serverSecretsUnavailable',
]);

export class McpSignInRefusal extends Error {
  constructor(
    readonly code: NonNullable<CanopyErrorPayload['code']>,
    readonly kind: CanopyErrorPayload['kind'],
    message: string,
    readonly retry: CanopyErrorPayload['retry'],
  ) {
    super(message);
    this.name = 'McpSignInRefusal';
  }
}

export function mcpSignInUnavailableError(
  refusal: McpSignInRefusal,
): CanopyOperationError {
  return classifyError(
    new CanopyOperationError({
      kind: 'unavailable',
      code: refusal.code,
      message: refusal.message,
      retry:
        refusal.retry.kind === 'never'
          ? { kind: 'never' }
          : { kind: 'same_request' },
    }),
    'external.service_unavailable',
  );
}

type SignInAnswer<T> =
  | { readonly answer: T }
  | { readonly refusal: McpSignInRefusal };

async function signInOnDaemon<T>(
  operation: string,
  grants: readonly McpServerRouteGrant[],
  send: (session: ElectronDaemonClient) => Promise<T>,
  requires?: SessionRequirements,
): Promise<T> {
  const route = await routeOnDaemon<SignInAnswer<T>>(
    operation,
    grants,
    DAEMON_MCP_SERVER_WRITE_PLATFORMS,
    async (session) => {
      try {
        return { answer: await send(session) };
      } catch (error) {
        const payload = payloadOf(error);
        if (
          payload?.code === undefined ||
          !MCP_SIGN_IN_REFUSAL_CODES.has(payload.code)
        )
          throw error;
        return {
          refusal: new McpSignInRefusal(
            payload.code,
            payload.kind,
            payload.message,
            payload.retry,
          ),
        };
      }
    },
    { windowCall: true, ...(requires && { requires }) },
  );
  if (!route.served) throw writeRefusal(operation, route.reason);
  if ('refusal' in route.value) throw route.value.refusal;
  return route.value.answer;
}

function requiredEnvironmentNames(error: unknown): readonly string[] | null {
  const parsed = CoreIntegrationMcpOAuthEnvironmentRequiredSchema.safeParse(
    payloadOf(error)?.details,
  );
  return parsed.success ? parsed.data.names : null;
}

function sendMcpSignInStart(
  params: CoreIntegrationMcpOAuthSignInStartParams,
  idempotencyKey: string,
): Promise<
  | { readonly started: CoreIntegrationMcpOAuthSignInStartResult }
  | { readonly environmentNames: readonly string[] }
> {
  return signInOnDaemon(
    'core.integration.mcpOAuth.signIn.start',
    MCP_SIGN_IN_GRANTS,
    async (session) => {
      try {
        const started = await session.instruction(
          'core.integration.mcpOAuth.signIn.start',
          {
            ...params,
            revision: CORE_INTEGRATION_MCP_OAUTH_CALLBACK_LISTENER_REVISION,
          },
          { metadata: { idempotencyKey } },
        );
        return { started };
      } catch (error) {
        const environmentNames = requiredEnvironmentNames(error);
        if (!environmentNames) throw error;
        return { environmentNames };
      }
    },
    CORE_INTEGRATION_MCP_OAUTH_SCHEMA_REVISIONS,
  );
}

export async function startMcpSignInInDaemon(
  params: CoreIntegrationMcpOAuthSignInStartParams,
  idempotencyKey: string,
): Promise<CoreIntegrationMcpOAuthSignInStartResult> {
  const first = await sendMcpSignInStart(params, idempotencyKey);
  if ('started' in first) return first.started;
  const { subject } = params;
  if (
    subject.kind !== 'plugin' ||
    subject.environment !== undefined ||
    'keyed' in params ||
    'preCheck' in params
  )
    throw new Error('The sign-in could not start.');
  const environment: Record<string, string> = {};
  for (const name of first.environmentNames) {
    const value = process.env[name];
    if (value !== undefined) environment[name] = value;
  }
  const second = await sendMcpSignInStart(
    { ...params, subject: { ...subject, environment } },
    randomUUID(),
  );
  if (!('started' in second)) throw new Error('The sign-in could not start.');
  return second.started;
}

export async function isMcpSignInConfigurationCurrentInDaemon(
  serverId: string,
  configId: string,
  configurationRevision: string,
): Promise<boolean> {
  const { current } = await signInOnDaemon(
    'core.integration.mcpOAuth.signIn.configuration.check',
    MCP_SIGN_IN_GRANTS,
    (session) =>
      session.query('core.integration.mcpOAuth.signIn.configuration.check', {
        serverId,
        configId,
        configurationRevision,
      }),
  );
  return current;
}

export function waitForMcpSignInCallbackInDaemon(
  flowId: string,
): Promise<CoreIntegrationMcpOAuthSignInCallbackWaitResult> {
  return signInOnDaemon(
    'core.integration.mcpOAuth.signIn.callback.wait',
    MCP_SIGN_IN_GRANTS,
    (session) =>
      session.query('core.integration.mcpOAuth.signIn.callback.wait', {
        flowId,
      }),
  );
}

export function completeMcpSignInInDaemon(
  params: CoreIntegrationMcpOAuthSignInCompleteParams,
): Promise<CoreIntegrationMcpOAuthSignInCompleteResult> {
  return signInOnDaemon(
    'core.integration.mcpOAuth.signIn.complete',
    MCP_SIGN_IN_GRANTS,
    (session) =>
      session.instruction('core.integration.mcpOAuth.signIn.complete', params),
  );
}

export async function cancelMcpSignInInDaemon(flowId: string): Promise<void> {
  await signInOnDaemon(
    'core.integration.mcpOAuth.signIn.cancel',
    MCP_SIGN_IN_GRANTS,
    (session) =>
      session.instruction('core.integration.mcpOAuth.signIn.cancel', {
        flowId,
      }),
  );
}

export async function runClaudeCodeMcpSignInInDaemon(
  params: CoreIntegrationMcpOAuthClaudeCodeSignInRunParams,
): Promise<CoreIntegrationMcpOAuthClaudeCodeSignInRunResult> {
  const operation = 'core.integration.mcpOAuth.claudeCode.signIn.run';
  const revision = CORE_INTEGRATION_MCP_OAUTH_CLAUDE_SETTINGS_REVISION;
  return signInOnDaemon<CoreIntegrationMcpOAuthClaudeCodeSignInRunResult>(
    operation,
    MCP_SIGN_IN_GRANTS,
    async (session) => {
      if (!params.worktree) return session.instruction(operation, params);
      if (!offersRequired(session, { [operation]: revision }))
        return { status: 'settings_unavailable' };
      return session.instruction(operation, { ...params, revision });
    },
  );
}

export async function cancelClaudeCodeMcpSignInInDaemon(
  signInId: string,
): Promise<void> {
  await signInOnDaemon(
    'core.integration.mcpOAuth.claudeCode.signIn.cancel',
    MCP_SIGN_IN_GRANTS,
    (session) =>
      session.instruction(
        'core.integration.mcpOAuth.claudeCode.signIn.cancel',
        { signInId },
      ),
  );
}

export function verifyMcpConnectionInDaemon(
  serverId: string,
  configId: string,
  configurationRevision: string | undefined,
  signal: AbortSignal,
): Promise<CatalogMcpServerConnectionVerifyResult> {
  return signInOnDaemon(
    'core.catalog.mcpServer.connection.verify',
    MCP_VERIFY_GRANTS,
    (session) =>
      session.instruction(
        'core.catalog.mcpServer.connection.verify',
        {
          serverId,
          configId,
          ...(configurationRevision !== undefined && { configurationRevision }),
        },
        { signal },
      ),
  );
}

export async function clearMcpOAuthTokenInDaemon(
  serverId: string,
  configId: string,
): Promise<boolean> {
  const { cleared } = await signInOnDaemon(
    'core.integration.mcpOAuth.token.clear',
    MCP_SIGN_IN_GRANTS,
    (session) =>
      session.instruction('core.integration.mcpOAuth.token.clear', {
        serverId,
        configId,
      }),
  );
  return cleared;
}

export interface McpOAuthPluginAliasAdoption {
  readonly definition: Extract<
    VaultMcpOAuthSubject,
    { kind: 'declared' }
  >['definition'];
  readonly config: Extract<
    VaultMcpOAuthSubject,
    { kind: 'declared' }
  >['config'];
  readonly sources: readonly {
    readonly serverId: string;
    readonly configId: string;
    readonly allowDiscoveredClient: boolean;
  }[];
}

export async function adoptMcpOAuthPluginAliasInDaemon(
  adoption: McpOAuthPluginAliasAdoption,
): Promise<void> {
  await signInOnDaemon(
    'core.integration.mcpOAuth.pluginAlias.adopt',
    MCP_SIGN_IN_GRANTS,
    (session) =>
      session.instruction('core.integration.mcpOAuth.pluginAlias.adopt', {
        definition: adoption.definition,
        config: adoption.config,
        sources: [...adoption.sources],
      }),
  );
}

const MCP_OAUTH_ACCESS_DEADLINE_MS = 60_000;

const MCP_OAUTH_ACCESS_GRANTS = [VAULT_EXECUTION_READ_GRANT] as const;

export class McpOAuthAccessUnavailableError extends Error {
  constructor(reason: string) {
    super(`MCP sign-in read unavailable: ${reason}.`);
    this.name = 'McpOAuthAccessUnavailableError';
  }
}

function accessDeadline(signal: AbortSignal | undefined): AbortSignal {
  const deadline = AbortSignal.timeout(MCP_OAUTH_ACCESS_DEADLINE_MS);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

export async function readMcpOAuthAccessTokenInDaemon(
  subject: VaultMcpOAuthSubject,
  upstreamUrl: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const bound = accessDeadline(signal);
  const route = await routeOnDaemon(
    'core.vault.executionSecret.read',
    MCP_OAUTH_ACCESS_GRANTS,
    DAEMON_MCP_SERVER_WRITE_PLATFORMS,
    (session) =>
      session.query(
        'core.vault.executionSecret.read',
        {
          purpose: 'mcp.upstream.forward',
          key: randomUUID(),
          sources: [{ kind: 'mcp-oauth-access', subject, upstreamUrl }],
        },
        { signal: bound },
      ),
    { deadline: bound },
  );
  if (!route.served) throw new McpOAuthAccessUnavailableError(route.reason);
  const { reads } = route.value;
  const [read] = reads;
  if (reads.length !== 1 || !read)
    throw new McpOAuthAccessUnavailableError('reply_invalid');
  if (read.status === 'missing') return null;
  if (read.status === 'unsupported')
    throw new McpOAuthAccessUnavailableError('unsupported');
  return read.value;
}

export async function rejectMcpOAuthAccessTokenInDaemon(
  subject: VaultMcpOAuthSubject,
  upstreamUrl: string,
  accessTokenSha256: string,
): Promise<boolean> {
  const bound = accessDeadline(undefined);
  const route = await routeOnDaemon(
    'core.vault.executionSecret.reject',
    MCP_OAUTH_ACCESS_GRANTS,
    DAEMON_MCP_SERVER_WRITE_PLATFORMS,
    (session) =>
      session.instruction(
        'core.vault.executionSecret.reject',
        {
          source: { kind: 'mcp-oauth-access', subject },
          upstreamUrl,
          accessTokenSha256,
        },
        { signal: bound },
      ),
    { deadline: bound },
  );
  if (!route.served) throw new McpOAuthAccessUnavailableError(route.reason);
  return route.value.invalidated;
}

export interface McpOAuthStatusReadSubject {
  readonly serverId: string;
  readonly configId: string;
  readonly binding: {
    readonly upstreamUrl: string | null;
    readonly upstreamUrlError?: string;
    readonly clientIdConfigured: boolean;
    readonly tokenUrlConfigured: boolean;
  };
}

export async function readMcpOAuthStatusInDaemon(
  subjects: readonly McpOAuthStatusReadSubject[],
): Promise<readonly CoreIntegrationMcpOAuthStatusFacts[] | null> {
  const deadline = AbortSignal.timeout(MCP_SERVER_READ_DEADLINE_MS);
  const route = await routeOnDaemon(
    'core.integration.mcpOAuth.status.read',
    MCP_SIGN_IN_GRANTS,
    DAEMON_MCP_SERVER_WRITE_PLATFORMS,
    (session) =>
      session.query(
        'core.integration.mcpOAuth.status.read',
        {
          subjects: subjects.map((subject) => ({
            serverId: subject.serverId,
            configId: subject.configId,
            binding: { ...subject.binding },
          })),
        },
        { signal: deadline },
      ),
    { deadline },
  );
  if (!route.served) return null;
  const { facts } = route.value;
  if (facts.length !== subjects.length)
    throw new Error('MCP sign-in status reply has the wrong length.');
  return facts;
}

export interface McpOAuthEventsStream {
  readonly signal: AbortSignal;
  readonly handle: CanopyClientStreamHandle<
    CoreIntegrationMcpOAuthEvent,
    unknown
  >;
}

export async function openMcpOAuthEventsInDaemon(): Promise<
  McpOAuthEventsStream | McpServerInProcessReason
> {
  const route = await routeOnDaemon(
    'core.integration.mcpOAuth.events',
    MCP_SIGN_IN_GRANTS,
    DAEMON_MCP_SERVER_WRITE_PLATFORMS,
    async (session) => ({
      signal: session.signal,
      handle: await session.openStream('core.integration.mcpOAuth.events', {
        cursor: null,
      }),
    }),
    { kind: 'streams' },
  );
  return route.served ? route.value : route.reason;
}

export type DesktopMcpServerStatusConfig =
  McpServerStatusEntry['configs'][number] & {
    readonly secureStorageFailure?: SecureStorageFailure;
  };

export function projectDesktopMcpServerStatusConfig(
  config: CatalogMcpServerStatusListEntry['configs'][number],
  target: 'main' | 'ipc',
): DesktopMcpServerStatusConfig {
  const secureStorageFailure =
    target === 'main' ? getSecureStorageFailure(config) : null;
  return {
    configId: config.configId,
    authStatus: mcpServerStatusAuthStatusV1(config.authStatus),
    ...(config.canRefresh !== undefined
      ? { canRefresh: config.canRefresh }
      : {}),
    ...(config.expiresAt !== undefined ? { expiresAt: config.expiresAt } : {}),
    ...(config.authErrorRevision !== undefined
      ? { authErrorRevision: config.authErrorRevision }
      : {}),
    ...(config.lastError !== undefined ? { lastError: config.lastError } : {}),
    ...(secureStorageFailure ? { secureStorageFailure } : {}),
  };
}

export async function listMcpServerStatusesInDaemon(account: {
  readonly expectedCloudAccountId?: string;
  readonly freshAccounts?: boolean;
  readonly reauth?: McpAccountReauthReport;
}): Promise<McpServerStatusEntry[] | null> {
  const operation = 'core.catalog.mcpServer.status.list';
  const { expectedCloudAccountId, freshAccounts, reauth } = account;
  const route = await routeOnDaemon<McpServerStatusEntry[] | null>(
    operation,
    READ_GRANTS,
    DAEMON_MCP_SERVER_READ_PLATFORMS,
    async (session) => {
      if (expectedCloudAccountId !== undefined)
        await getDaemonDomainRoute<CloudAccountDaemonRoute>(
          DAEMON_DOMAIN_IDS.cloudAccount,
        )?.admissionIdentity(session);
      const result = await session.query('core.catalog.mcpServer.status.list', {
        revision: CORE_CATALOG_MCP_SERVER_STATUS_ACCOUNT_REVISION,
        ...(freshAccounts ? { freshAccounts: true } : {}),
        ...(reauth ? { reauth } : {}),
        ...accountMeta({ expectedCloudAccountId }),
      });
      if (result.accountChanged) return null;
      return result.statuses.map(toMcpServerStatusEntry);
    },
    {
      windowCall: true,
      requires: {
        [operation]: CORE_CATALOG_MCP_SERVER_STATUS_ACCOUNT_REVISION,
      },
    },
  );
  if (!route.served) throw readRefusal(operation, route.reason);
  return route.value;
}

function toMcpServerStatusEntry(
  entry: CatalogMcpServerStatusListEntry,
): McpServerStatusEntry {
  return {
    serverId: entry.serverId,
    transport: entry.transport,
    connectionStatus: entry.connectionStatus,
    reachability: entry.reachability,
    ...(entry.handler !== undefined ? { handler: entry.handler } : {}),
    ...(entry.handlerSource !== undefined
      ? { handlerSource: entry.handlerSource }
      : {}),
    configs: entry.configs.map((config) =>
      projectDesktopMcpServerStatusConfig(config, 'ipc'),
    ),
    ...(entry.lastCheckedAt !== undefined
      ? { lastCheckedAt: entry.lastCheckedAt }
      : {}),
    ...(typeof entry['probeStartedAt'] === 'string'
      ? { probeStartedAt: entry['probeStartedAt'] }
      : {}),
  };
}

function toMcpServerIndexEntry(
  entry: CatalogMcpServerIndexEntry,
): McpServerIndexEntry {
  return {
    id: entry.id,
    name: entry.name,
    description: entry.description,
    type: entry.type,
    configs: entry.configs.map((c) => ({
      id: c.id,
      name: c.name,
      enabled: c.enabled,
    })),
    ...(entry.logoUrl !== undefined ? { logoUrl: entry.logoUrl } : {}),
    ...(entry.curatedKey !== undefined ? { curatedKey: entry.curatedKey } : {}),
    ...(entry.urlHost !== undefined ? { urlHost: entry.urlHost } : {}),
    ...(entry.urlScheme !== undefined ? { urlScheme: entry.urlScheme } : {}),
    ...(entry.scope !== undefined ? { scope: entry.scope } : {}),
    ...(entry.authHandler !== undefined
      ? { authHandler: entry.authHandler }
      : {}),
    ...(entry.accountConnectionId !== undefined
      ? { accountConnectionId: entry.accountConnectionId }
      : {}),
    ...(entry.createdAt !== undefined ? { createdAt: entry.createdAt } : {}),
    updatedAt: entry.updatedAt,
  };
}

export function loadMcpServerIndexInDaemon(
  inProcess: () => Promise<{
    readonly index: McpServersIndexFile;
    readonly backfilled: boolean;
  }>,
  options?: McpServerCallOptions & {
    readonly serializeDaemonCall?: (
      fn: () => Promise<{
        readonly index: McpServersIndexFile;
        readonly backfilled: boolean;
      }>,
    ) => Promise<{
      readonly index: McpServersIndexFile;
      readonly backfilled: boolean;
    }>;
  },
): Promise<{
  readonly value: {
    readonly index: McpServersIndexFile;
    readonly backfilled: boolean;
  };
  readonly servedByDaemon: boolean;
}> {
  return runOnDaemon(
    'core.catalog.mcpServer.index.list',
    READ_GRANTS,
    DAEMON_MCP_SERVER_READ_PLATFORMS,
    async (session) => {
      const result: CatalogMcpServerIndexListResult = await session.query(
        'core.catalog.mcpServer.index.list',
        {},
      );
      const servers = result.servers.map(toMcpServerIndexEntry);
      return {
        index: { version: 1 as const, servers },
        backfilled: result.backfilled,
      };
    },
    inProcess,
    options,
  );
}

export function loadMcpServerInDaemon(
  serverId: string,
  inProcess: () => Promise<McpServerFileView>,
  options?: McpServerCallOptions,
): Promise<{
  readonly value: McpServerFileView;
  readonly servedByDaemon: boolean;
}> {
  return runOnDaemon<McpServerFileView>(
    'core.catalog.mcpServer.get',
    READ_GRANTS,
    DAEMON_MCP_SERVER_READ_PLATFORMS,
    async (session) => {
      const file: CatalogMcpServerFileView = await session.query(
        'core.catalog.mcpServer.get',
        { serverId },
      );
      return file;
    },
    inProcess,
    options,
  );
}

export async function saveMcpServerInDaemon(
  params: unknown,
  options?: {
    readonly serializeDaemonCall?: (
      assignedId: string,
      fn: () => Promise<McpServerFileView>,
    ) => Promise<McpServerFileView>;
    readonly reconcileAfterSendFailure?: (
      assignedId: string,
    ) => Promise<McpServerFileView | undefined>;
  },
): Promise<McpServerFileView> {
  const operation = 'core.catalog.mcpServer.save';
  const parsed = CatalogMcpServerSaveParamsSchema.safeParse(params);
  if (!parsed.success) {
    throw new CanopyOperationError({
      kind: 'invalid_argument',
      message: `MCP server save rejected: ${parsed.error.issues.map((issue) => issue.message).join('; ')}`,
      retry: { kind: 'never' },
    });
  }
  const assignedId = parsed.data.definition.id || randomUUID();
  const request: CatalogMcpServerSaveParams = parsed.data.definition.id
    ? parsed.data
    : {
        ...parsed.data,
        definition: { ...parsed.data.definition, id: assignedId },
      };
  const serializeDaemonCall = options?.serializeDaemonCall;
  const reconcileAfterSendFailure = options?.reconcileAfterSendFailure;
  const route = await routeOnDaemon<McpServerFileView>(
    operation,
    WRITE_GRANTS,
    DAEMON_MCP_SERVER_WRITE_PLATFORMS,
    async (session) => {
      const saved: CatalogMcpServerFileView = await session.instruction(
        'core.catalog.mcpServer.save',
        request,
      );
      return saved;
    },
    {
      windowCall: true,
      ...(serializeDaemonCall
        ? {
            serializeDaemonCall: (
              fn: () => Promise<McpServerFileView>,
            ): Promise<McpServerFileView> =>
              serializeDaemonCall(assignedId, fn),
          }
        : {}),
      ...(reconcileAfterSendFailure
        ? {
            reconcileAfterSendFailure: (): Promise<
              McpServerFileView | undefined
            > => reconcileAfterSendFailure(assignedId),
          }
        : {}),
    },
  );
  return servedWrite(operation, route);
}

export async function rewriteMcpRefsInDaemon(
  params: CatalogMcpServerRefsRewriteParams,
): Promise<number> {
  const route = await routeOnDaemon(
    'core.catalog.mcpServer.refs.rewriteScope',
    WRITE_GRANTS,
    DAEMON_MCP_SERVER_WRITE_PLATFORMS,
    async (session) => {
      const result = await session.instruction(
        'core.catalog.mcpServer.refs.rewriteScope',
        params,
      );
      return result.chats;
    },
    { windowCall: true },
  );
  if (!route.served) throw daemonNotOfferedError();
  return route.value;
}

export interface McpServerDeletePlan {
  readonly source: CatalogMcpServerLeafIdentity | null;
}

export interface McpServerRemovalDaemon {
  plan(): Promise<McpServerDeletePlan>;
  delete(precondition: CatalogMcpServerDeletePrecondition): Promise<void>;
}

export type McpServerRemovalLocalStep = <R>(
  step: () => Promise<R>,
) => Promise<R>;

const CONTEXT_GET_INSTANCE_REVISION = 2;

function ownerFenceNotOffered(): McpLocalStepError {
  logMainProcessWarn('MCP server delete refused unsent', {
    operation: 'core.catalog.mcpServer.delete',
    reason: 'owner_fence_not_advertised',
  });
  return new McpLocalStepError(outage());
}

export async function removeMcpServerInDaemon<T>(
  serverId: string,
  flow: (
    daemon: McpServerRemovalDaemon,
    local: McpServerRemovalLocalStep,
  ) => Promise<T>,
  options?: {
    readonly beforeSend?: () => Promise<void>;
    readonly deleteScope?: () => McpDeleteScope;
  },
): Promise<T> {
  const beforeSend = options?.beforeSend;
  const deleteScope = options?.deleteScope;
  const route = await routeOnDaemon<T>(
    'core.catalog.mcpServer.delete',
    WRITE_GRANTS,
    DAEMON_MCP_SERVER_WRITE_PLATFORMS,
    async (session) => {
      let sent = false;
      let flowStepRan = false;
      const local: McpServerRemovalLocalStep = (run) => {
        flowStepRan = true;
        return localStep(run);
      };
      const readScopeFence = async (
        scope: McpDeleteScope,
        first: boolean,
      ): Promise<CatalogMcpServerDeleteScopeFence> => {
        if (scope.project && !offersDeleteOwnerFence(session))
          throw ownerFenceNotOffered();
        const operation = 'core.workspace.context.get';
        let read: unknown;
        try {
          read = await sendOnOpenSession(session, () =>
            session.query(operation, {
              revision: CONTEXT_GET_INSTANCE_REVISION,
            }),
          );
        } catch (error) {
          if (notForwarded(error)) throw error;
          const { unreachable } = afterSend(session, error);
          if (unreachable !== null) {
            if (first) throw new McpReadReplyLost(unreachable);
            noteUnreachable(operation, unreachable);
            throw new McpLocalStepError(
              new McpOrdinaryRemovalError(
                'preflight',
                'none',
                'daemon_unreachable',
              ),
            );
          }
          read = undefined;
        }
        const context =
          CoreWorkspaceContextInstanceSnapshotSchema.safeParse(read);
        if (!context.success)
          throw new McpLocalStepError(
            new McpOrdinaryRemovalError(
              'preflight',
              'none',
              'preflight_unavailable',
            ),
          );
        if (context.data.revision !== scope.revision)
          throw new McpLocalStepError(scopeChangedError());
        return {
          accountId: scope.accountId,
          instanceId: context.data.instanceId,
          accountEpoch: context.data.accountEpoch,
          revision: scope.revision,
          context: scope.context,
          ...(scope.project && { project: scope.project }),
        };
      };
      const step = async <R>(
        operation: string,
        call: () => Promise<R>,
        prepare?: (first: boolean) => Promise<void>,
      ): Promise<R> => {
        const first = !sent;
        const afterFlowStep = flowStepRan;
        sent = true;
        flowStepRan = true;
        function stepFailed(error: unknown): never {
          if (
            error instanceof McpLocalStepError ||
            error instanceof McpReadReplyLost
          )
            throw error;
          const { unreachable } = afterSend(session, error);
          if (notForwarded(error)) {
            if (first) throw error;
            if (unreachable !== null) noteUnreachable(operation, unreachable);
            throw new McpOrdinaryRemovalError(
              'preflight',
              'none',
              'daemon_unreachable',
            );
          }
          const isPlan = operation === 'core.catalog.mcpServer.delete.plan';
          if (isPlan && unreachable !== null) {
            if (first) throw new McpReadReplyLost(unreachable);
            noteUnreachable(operation, unreachable);
            throw new McpOrdinaryRemovalError(
              'preflight',
              'none',
              'daemon_unreachable',
            );
          }
          const isDelete = operation === 'core.catalog.mcpServer.delete';
          const unconfirmed =
            isDelete && (unreachable !== null || unansweredWrite(error));
          const deleteUnconfirmed = (): McpOrdinaryRemovalError =>
            new McpOrdinaryRemovalError(
              'serverUnlink',
              'unknown',
              'delete_unconfirmed',
            );
          if (unconfirmed && afterFlowStep) {
            if (unreachable !== null) noteUnreachable(operation, unreachable);
            throw deleteUnconfirmed();
          }
          if (
            !isPlan &&
            (unconfirmed ||
              session.signal.aborted ||
              daemonUnreachableReason(error) !== null)
          )
            throw error;
          if (isDelete && isScopeChangedRefusal(error))
            throw new McpLocalStepError(scopeChangedError());
          if (declinedFallbackReason(error) !== null) {
            if (first) throw error;
            throw new McpOrdinaryRemovalError(
              'preflight',
              'none',
              'daemon_declined',
            );
          }
          const translated = translateDomainError(operation, error);
          if (isPlan && !(translated instanceof McpOrdinaryRemovalError))
            throw new McpOrdinaryRemovalError(
              'preflight',
              'none',
              'preflight_unavailable',
            );
          if (
            isDelete &&
            afterFlowStep &&
            !(translated instanceof McpOrdinaryRemovalError)
          )
            throw deleteUnconfirmed();
          throw translated;
        }
        let dispatched = false;
        const send = async (): Promise<R> => {
          if (beforeSend) await localStep(beforeSend);
          if (prepare) {
            await prepare(first);
            if (beforeSend)
              try {
                await beforeSend();
              } catch {
                throw new McpLocalStepError(scopeChangedError());
              }
          }
          return sendOnOpenSession(session, () => {
            dispatched = true;
            return call();
          });
        };
        try {
          return await send();
        } catch (error) {
          const unserved =
            !dispatched ||
            notForwarded(error) ||
            declinedFallbackReason(error) !== null;
          try {
            stepFailed(error);
          } catch (failure) {
            const answer =
              failure instanceof McpLocalStepError ? failure.failure : failure;
            if (unserved || removalChangedNothing(answer))
              withNoEffects(failure);
            throw failure;
          }
        }
      };
      if (
        deleteScope &&
        (await localStep(() => Promise.resolve(deleteScope()))).project &&
        !offersDeleteOwnerFence(session)
      )
        throw ownerFenceNotOffered();
      try {
        return await flow(
          {
            plan: () =>
              step('core.catalog.mcpServer.delete.plan', async () => {
                const result: CatalogMcpServerDeletePlanResult =
                  await session.query('core.catalog.mcpServer.delete.plan', {
                    serverId,
                  });
                return { source: result.source };
              }),
            delete: (precondition) => {
              let scopeFence: CatalogMcpServerDeleteScopeFence | undefined;
              return step(
                'core.catalog.mcpServer.delete',
                async () => {
                  await session.instruction('core.catalog.mcpServer.delete', {
                    serverId,
                    revision: scopeFence?.project
                      ? CORE_CATALOG_MCP_SERVER_DELETE_OWNER_FENCE_REVISION
                      : CORE_CATALOG_MCP_SERVER_DELETE_REVISION,
                    precondition,
                    ...(scopeFence && { scopeFence }),
                  });
                },
                deleteScope
                  ? async (first): Promise<void> => {
                      scopeFence = await readScopeFence(deleteScope(), first);
                    }
                  : undefined,
              );
            },
          },
          local,
        );
      } catch (error) {
        if (error instanceof McpOrdinaryRemovalError)
          throw new McpLocalStepError(error);
        throw error;
      }
    },
    {
      windowCall: true,
      requires: {
        'core.catalog.mcpServer.delete':
          CORE_CATALOG_MCP_SERVER_DELETE_REVISION,
        'core.catalog.mcpServer.delete.plan': 1,
        ...(deleteScope && {
          'core.workspace.context.get': CONTEXT_GET_INSTANCE_REVISION,
        }),
      },
    },
  );
  return servedWrite('core.catalog.mcpServer.delete', route);
}

function deleteRevisionOf(session: ElectronDaemonClient): number {
  return (
    session.manifest.schemaRevisions?.get('core.catalog.mcpServer.delete') ?? 1
  );
}

function offersDeleteOwnerFence(session: ElectronDaemonClient): boolean {
  return (
    deleteRevisionOf(session) >=
    CORE_CATALOG_MCP_SERVER_DELETE_OWNER_FENCE_REVISION
  );
}

export async function deleteMcpServerInDaemon(
  serverId: string,
  beforeSend?: () => Promise<void>,
): Promise<void> {
  const operation = 'core.catalog.mcpServer.delete';
  const route = await routeOnDaemon<void>(
    operation,
    WRITE_GRANTS,
    DAEMON_MCP_SERVER_WRITE_PLATFORMS,
    async (session) => {
      await session.instruction('core.catalog.mcpServer.delete', {
        serverId,
        revision: CORE_CATALOG_MCP_SERVER_DELETE_REVISION,
      });
    },
    {
      windowCall: true,
      requires: { [operation]: CORE_CATALOG_MCP_SERVER_DELETE_REVISION },
      ...(beforeSend && { beforeSend }),
    },
  );
  servedWrite(operation, route);
}

export async function setMcpConfigEnabledInDaemon(
  serverId: string,
  configId: string,
  enabled: boolean,
  options?: { readonly beforeSend?: () => Promise<void> },
): Promise<boolean> {
  const operation = 'core.catalog.mcpServer.config.setEnabled';
  const route = await routeOnDaemon<boolean>(
    operation,
    WRITE_GRANTS,
    DAEMON_MCP_SERVER_WRITE_PLATFORMS,
    async (session) => {
      const result: CatalogMcpServerConfigSetEnabledResult =
        await session.instruction('core.catalog.mcpServer.config.setEnabled', {
          serverId,
          configId,
          enabled,
        });
      return result.changed;
    },
    { ...options, windowCall: true },
  );
  return servedWrite(operation, route);
}

export interface McpServerProbeCallOptions extends McpServerCallOptions {
  readonly account?: {
    readonly expectedCloudAccountId: string | undefined;
  };
}

function accountProbeRefusal(
  operation: string,
  reason: McpServerInProcessReason,
): CanopyOperationError {
  logMainProcessWarn('MCP account probe refused', { operation, reason });
  return isOutageReason(reason) || reason === 'platform'
    ? daemonOutageError()
    : daemonNotOfferedError();
}

const MCP_ACCOUNT_SIGN_IN_REQUIRED_CODE =
  'core.catalog.mcpServer.accountSignInRequired';

function accountSignInRequiredError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: MCP_ACCOUNT_SIGN_IN_REQUIRED_CODE,
    message: ACCOUNT_MCP_SIGN_IN_MESSAGE,
    retry: { kind: 'never' },
  });
}

function requireAccountBinding(
  expectedCloudAccountId: string | undefined,
): (() => Promise<void>) | undefined {
  return expectedCloudAccountId === undefined
    ? () => Promise.reject(accountSignInRequiredError())
    : undefined;
}

function accountMeta(account: McpServerProbeCallOptions['account']): {
  readonly _meta?: { readonly expectedCloudAccountId: string };
} {
  return account?.expectedCloudAccountId !== undefined
    ? { _meta: { expectedCloudAccountId: account.expectedCloudAccountId } }
    : {};
}

async function runProbeOnDaemon<T>(
  operation: string,
  call: (session: ElectronDaemonClient) => Promise<T>,
  inProcess: () => Promise<T>,
  options?: McpServerProbeCallOptions,
): Promise<{ readonly value: T; readonly servedByDaemon: boolean }> {
  if (!options?.account) {
    return runOnDaemon<T>(
      operation,
      WRITE_GRANTS,
      DAEMON_MCP_SERVER_PROBE_PLATFORMS,
      call,
      inProcess,
      options,
    );
  }
  const unbound = requireAccountBinding(options.account.expectedCloudAccountId);
  const route = await routeOnDaemon<T>(
    operation,
    WRITE_GRANTS,
    DAEMON_MCP_SERVER_PROBE_PLATFORMS,
    call,
    {
      windowCall: options.windowCall === true,
      alsoRequires: MCP_ACCOUNT_PROBE_MARKER_OPERATION,
      ...(unbound ? { beforeSend: unbound } : {}),
    },
  );
  if (!route.served) throw accountProbeRefusal(operation, route.reason);
  return { value: route.value, servedByDaemon: true };
}

export function accountProbeReroutedRefusal(
  operation:
    | 'core.catalog.mcpServer.health.check'
    | 'core.catalog.mcpServer.connection.test',
): CanopyOperationError {
  logMainProcessWarn('MCP account probe refused', {
    operation,
    reason: 'rerouted',
  });
  return daemonOutageError();
}

function accountProbeStaleOf(result: { readonly [key: string]: unknown }): {
  readonly accountProbeStale?: true;
} {
  return result['accountProbeStale'] === true
    ? { accountProbeStale: true }
    : {};
}

export async function checkMcpServerHealthInDaemon(
  serverId: string,
  configId: string | undefined,
  inProcess: () => Promise<McpServerHealthCheckResult>,
  options?: McpServerProbeCallOptions,
): Promise<{
  readonly value: McpServerHealthCheckResult;
  readonly servedByDaemon: boolean;
  readonly accountProbeStale?: true;
}> {
  const { value, servedByDaemon } = await runProbeOnDaemon<{
    readonly result: McpServerHealthCheckResult;
    readonly accountProbeStale?: true;
  }>(
    'core.catalog.mcpServer.health.check',
    async (session) => {
      const result: CatalogMcpServerHealthCheckResult =
        await session.instruction('core.catalog.mcpServer.health.check', {
          serverId,
          ...(configId !== undefined ? { configId } : {}),
          ...accountMeta(options?.account),
        });
      return {
        result: {
          serverId: result.serverId,
          ...(result.configId !== undefined
            ? { configId: result.configId }
            : {}),
          status: result.status,
          ...(result.statusCode !== undefined
            ? { statusCode: result.statusCode }
            : {}),
          message: result.message,
          ...(result.responseTime !== undefined
            ? { responseTime: result.responseTime }
            : {}),
          checkedAt: result.checkedAt,
        },
        ...accountProbeStaleOf(result),
      };
    },
    async () => ({ result: await inProcess() }),
    options,
  );
  return {
    value: value.result,
    servedByDaemon,
    ...(value.accountProbeStale === true ? { accountProbeStale: true } : {}),
  };
}

export async function testMcpServerConnectionInDaemon(
  serverId: string,
  configId: string | undefined,
  inProcess: () => Promise<McpServerTestConnectionResult>,
  options?: McpServerProbeCallOptions,
): Promise<{
  readonly value: McpServerTestConnectionResult;
  readonly servedByDaemon: boolean;
  readonly accountConnectionId?: string;
  readonly accountConnectionRevision?: string;
  readonly accountProbeStale?: true;
}> {
  const { value, servedByDaemon } = await runProbeOnDaemon<{
    readonly result: McpServerTestConnectionResult;
    readonly accountConnectionId?: string;
    readonly accountConnectionRevision?: string;
    readonly accountProbeStale?: true;
  }>(
    'core.catalog.mcpServer.connection.test',
    async (session) => {
      const result: CatalogMcpServerTestConnectionResult =
        await session.instruction('core.catalog.mcpServer.connection.test', {
          serverId,
          ...(configId !== undefined ? { configId } : {}),
          ...accountMeta(options?.account),
        });
      const accountConnectionId = result['accountConnectionId'];
      const accountConnectionRevision = result['accountConnectionRevision'];
      return {
        result: {
          serverId: result.serverId,
          ...(result.configId !== undefined
            ? { configId: result.configId }
            : {}),
          success: result.success,
          message: result.message,
          ...(result.error !== undefined ? { error: result.error } : {}),
          ...(result.endpointReachable !== undefined
            ? { endpointReachable: result.endpointReachable }
            : {}),
          ...(result.tools !== undefined ? { tools: result.tools } : {}),
          ...(result.responseTime !== undefined
            ? { responseTime: result.responseTime }
            : {}),
        },
        ...(typeof accountConnectionId === 'string'
          ? { accountConnectionId }
          : {}),
        ...(typeof accountConnectionRevision === 'string'
          ? { accountConnectionRevision }
          : {}),
        ...accountProbeStaleOf(result),
      };
    },
    async () => ({ result: await inProcess() }),
    options,
  );
  return {
    value: value.result,
    servedByDaemon,
    ...(value.accountConnectionId !== undefined
      ? { accountConnectionId: value.accountConnectionId }
      : {}),
    ...(value.accountConnectionRevision !== undefined
      ? { accountConnectionRevision: value.accountConnectionRevision }
      : {}),
    ...(value.accountProbeStale === true ? { accountProbeStale: true } : {}),
  };
}

export async function discoverAccountMcpToolsInDaemon(
  connectionId: string,
  expectedCloudAccountId: string | undefined,
  options?: McpServerCallOptions,
): Promise<McpServerToolsCacheEntry> {
  const operation = MCP_ACCOUNT_PROBE_MARKER_OPERATION;
  const unbound = requireAccountBinding(expectedCloudAccountId);
  const route = await routeOnDaemon<McpServerToolsCacheEntry>(
    operation,
    ACCOUNT_DISCOVER_GRANTS,
    DAEMON_MCP_SERVER_PROBE_PLATFORMS,
    async (session) => {
      const result: CatalogMcpServerAccountToolsDiscoverResult =
        await session.query('core.catalog.mcpServer.accountTools.discover', {
          connectionId,
          ...accountMeta({ expectedCloudAccountId }),
        });
      return { tools: [...result.tools], discoveredAt: result.discoveredAt };
    },
    {
      windowCall: options?.windowCall === true,
      ...(unbound ? { beforeSend: unbound } : {}),
    },
  );
  if (!route.served) throw accountProbeRefusal(operation, route.reason);
  return route.value;
}

export function getMcpServerToolsInDaemon(
  serverId: string,
  configId: string | undefined,
  oauthRevision: string | undefined,
  inProcess: () => Promise<McpServerToolsCacheEntry | null>,
  options?: McpServerCallOptions,
): Promise<{
  readonly value: McpServerToolsCacheEntry | null;
  readonly servedByDaemon: boolean;
}> {
  return runOnDaemon<McpServerToolsCacheEntry | null>(
    'core.catalog.mcpServer.tools.get',
    READ_GRANTS,
    DAEMON_MCP_SERVER_READ_PLATFORMS,
    async (session) => {
      const result = await session.query('core.catalog.mcpServer.tools.get', {
        serverId,
        ...(configId !== undefined ? { configId } : {}),
        ...(oauthRevision !== undefined ? { oauthRevision } : {}),
      });
      const entry: CatalogMcpServerToolsCacheEntry | null = result.entry;
      if (!entry) return null;
      return {
        tools: [...entry.tools],
        discoveredAt: entry.discoveredAt,
        ...(entry.sourceFingerprint !== undefined
          ? { sourceFingerprint: entry.sourceFingerprint }
          : {}),
      };
    },
    inProcess,
    options,
  );
}

export function listDetectedMcpServersInDaemon(
  rawSelections: unknown,
  inProcess: () => Promise<ListDetectedMcpServersResponse>,
  options?: McpServerCallOptions,
): Promise<{
  readonly value: ListDetectedMcpServersResponse;
  readonly servedByDaemon: boolean;
}> {
  const parsed = McpServerDetectedSelectionsSchema.safeParse(rawSelections);
  if (!parsed.success) {
    return inProcess().then((value) => ({ value, servedByDaemon: false }));
  }
  const selections: CatalogMcpServerDetectedSelections = parsed.data;
  return runOnDaemon<ListDetectedMcpServersResponse>(
    'core.catalog.mcpServer.detected.list',
    READ_GRANTS,
    DAEMON_MCP_SERVER_READ_PLATFORMS,
    async (session) => {
      const result: CatalogMcpServerDetectedListResult = await session.query(
        'core.catalog.mcpServer.detected.list',
        { selections },
      );
      return {
        servers: result.servers,
        warnings: result.warnings,
      };
    },
    inProcess,
    options,
  );
}

export type McpServerIndexState = CatalogMcpServerIndexState;

export type McpServerIndexRoutingRow = CatalogMcpServerIndexRoutingRow;

export interface McpServerIndexRead {
  readonly index: McpServersIndexFile;
  readonly state: McpServerIndexState;
  readonly backfilled: boolean;
  readonly routing: readonly McpServerIndexRoutingRow[] | undefined;
}

export type McpServerViewRead =
  | { readonly kind: 'found'; readonly file: McpServerFileView }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unreadable' };

export class McpServerIndexUnreadableError extends Error {
  constructor() {
    super("The MCP server list couldn't be read.");
    this.name = 'McpServerIndexUnreadableError';
  }
}

const readRefusals = new WeakSet<object>();
const replyInvalidRefusals = new WeakSet<object>();

function readRefusal(
  operation: string,
  reason: McpServerInProcessReason | 'refused' | 'deadline' | 'reply_invalid',
): CanopyOperationError {
  logMainProcessWarn('MCP server read refused', { operation, reason });
  const outage =
    reason === 'refused' ||
    reason === 'deadline' ||
    (reason !== 'reply_invalid' && isOutageReason(reason));
  const error = outage
    ? daemonOutageError()
    : classifyError(
        daemonNotOfferedError(),
        'external.background_service_unavailable',
      );
  readRefusals.add(error);
  if (reason === 'reply_invalid') replyInvalidRefusals.add(error);
  return error;
}

export function isMcpServerReadRefusal(error: unknown): boolean {
  return typeof error === 'object' && error !== null && readRefusals.has(error);
}

export function isMcpServerReplyInvalidRefusal(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    replyInvalidRefusals.has(error)
  );
}

const LOCAL_REFUSAL = Symbol('local refusal');

const DEADLINE_REFUSAL = Symbol('deadline refusal');

const REPLY_INVALID = Symbol('reply invalid');

function isInvalidReply(
  error: unknown,
  session: ElectronDaemonClient,
): boolean {
  return !session.signal.aborted && payloadOf(error)?.kind === 'internal';
}

const READ_LEASE_FENCES: ReadonlyArray<
  Pick<CanopyErrorPayload, 'kind' | 'message'>
> = [
  { kind: 'not_found', message: 'The client lease expired.' },
  { kind: 'cancelled', message: 'The client lease was released.' },
  {
    kind: 'failed_precondition',
    message: 'The client lease moved to another connection.',
  },
];

function isReadLeaseFence(error: unknown): boolean {
  const payload = payloadOf(error);
  return (
    payload !== undefined &&
    payload.code === undefined &&
    READ_LEASE_FENCES.some(
      (fence) =>
        fence.kind === payload.kind && fence.message === payload.message,
    )
  );
}

export const MCP_SERVER_READ_MAX_IN_FLIGHT = 16;

export const MCP_SERVER_READ_CAPACITY_RETRIES = 2;

export const MCP_SERVER_READ_DEADLINE_MS = 30_000;

const MAX_CAPACITY_RETRY_DELAY_MS = 1_000;
const DEFAULT_CAPACITY_RETRY_DELAY_MS = 100;

let readsInFlight = 0;
const readWaiters: Array<() => void> = [];

function waitForReadSlot(signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const grant = (): void => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = (): void => {
      const at = readWaiters.indexOf(grant);
      if (at === -1) return;
      readWaiters.splice(at, 1);
      reject(new ReadDeadlinePassed());
    };
    readWaiters.push(grant);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function releaseReadSlot(): void {
  const next = readWaiters.shift();
  if (next) next();
  else readsInFlight -= 1;
}

async function withReadSlot<T>(
  call: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) throw new ReadDeadlinePassed();
  if (readsInFlight >= MCP_SERVER_READ_MAX_IN_FLIGHT) {
    await waitForReadSlot(signal);
  } else {
    readsInFlight += 1;
  }
  if (signal.aborted) {
    releaseReadSlot();
    throw new ReadDeadlinePassed();
  }
  let running: Promise<T>;
  try {
    running = call();
  } catch (error) {
    releaseReadSlot();
    throw error;
  }
  void running.then(releaseReadSlot, releaseReadSlot);
  if (signal.aborted) throw new ReadDeadlinePassed();
  let onAbort = (): void => undefined;
  const passed = new Promise<never>((_resolve, reject) => {
    onAbort = (): void => reject(new ReadDeadlinePassed());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([running, passed]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

function capacityRetry(error: unknown): number | 'refuse' | null {
  const payload = payloadOf(error);
  if (payload?.kind !== 'resource_exhausted') return null;
  if (payload.retry.kind === 'never') return 'refuse';
  return Math.min(
    payload.retry.delayMs ?? DEFAULT_CAPACITY_RETRY_DELAY_MS,
    MAX_CAPACITY_RETRY_DELAY_MS,
  );
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new ReadDeadlinePassed());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function readDeadline(batch?: AbortSignal): {
  readonly signal: AbortSignal;
  done(): void;
} {
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  const timer = setTimeout(abort, MCP_SERVER_READ_DEADLINE_MS);
  if (batch?.aborted) abort();
  else batch?.addEventListener('abort', abort, { once: true });
  return {
    signal: controller.signal,
    done: () => {
      clearTimeout(timer);
      batch?.removeEventListener('abort', abort);
    },
  };
}

export interface McpServerReadOptions {
  readonly signal?: AbortSignal;
}

async function readOnDaemon<T>(
  operation: string,
  call: (session: ElectronDaemonClient) => Promise<T>,
  options?: McpServerReadOptions,
  grants: readonly McpServerRouteGrant[] = READ_GRANTS,
): Promise<T> {
  const deadline = readDeadline(options?.signal);
  try {
    return await readOnDaemonBy(operation, call, deadline.signal, grants);
  } finally {
    deadline.done();
  }
}

async function readOnDaemonBy<T>(
  operation: string,
  call: (session: ElectronDaemonClient) => Promise<T>,
  deadline: AbortSignal,
  grants: readonly McpServerRouteGrant[],
): Promise<T> {
  let route: DaemonRoute<T | typeof LOCAL_REFUSAL | typeof DEADLINE_REFUSAL>;
  try {
    route = await routeOnDaemon<
      T | typeof LOCAL_REFUSAL | typeof DEADLINE_REFUSAL
    >(
      operation,
      grants,
      DAEMON_MCP_SERVER_READ_PLATFORMS,
      async (session) => {
        for (let attempt = 0; ; attempt += 1) {
          try {
            return await withReadSlot(() => call(session), deadline);
          } catch (error) {
            if (error instanceof ReadDeadlinePassed) return DEADLINE_REFUSAL;
            const retry = session.signal.aborted ? null : capacityRetry(error);
            if (retry !== null) {
              if (
                retry !== 'refuse' &&
                attempt < MCP_SERVER_READ_CAPACITY_RETRIES
              ) {
                try {
                  await delay(retry, deadline);
                } catch {
                  return DEADLINE_REFUSAL;
                }
                if (session.signal.aborted) throw error;
                continue;
              }
              return LOCAL_REFUSAL;
            }
            if (
              !session.signal.aborted &&
              daemonUnreachableReason(error) === null &&
              (isElectronDaemonRefusal(error) ||
                isElectronDaemonPreForwardRefusal(error) ||
                payloadOf(error)?.kind === 'unavailable' ||
                isReadLeaseFence(error))
            ) {
              return LOCAL_REFUSAL;
            }
            throw error;
          }
        }
      },
      { windowCall: true, deadline },
    );
  } catch (error) {
    if (error instanceof ReadDeadlinePassed) {
      throw readRefusal(operation, 'deadline');
    }
    if (isMcpServerReadRefusal(error)) throw error;
    if (isElectronDaemonRefusal(error)) throw readRefusal(operation, 'refused');
    if (
      error instanceof CanopyOperationError &&
      error.payload.kind === 'unavailable'
    ) {
      logMainProcessWarn('MCP server read refused', {
        operation,
        reason: 'outage',
      });
      readRefusals.add(error);
    }
    throw error;
  }
  if (!route.served) throw readRefusal(operation, route.reason);
  if (route.value === LOCAL_REFUSAL) throw readRefusal(operation, 'refused');
  if (route.value === DEADLINE_REFUSAL) {
    throw readRefusal(operation, 'deadline');
  }
  return route.value;
}

const REVISION_NOT_ADVERTISED = Symbol('revision not advertised');

function offersStoredValues(
  session: ElectronDaemonClient,
  operation: string,
): boolean {
  return (
    (session.manifest.schemaRevisions?.get(operation) ?? 1) >=
    CORE_CATALOG_MCP_SERVER_STORED_VALUES_REVISION
  );
}

export async function readMcpServerIndexFromDaemon(
  options?: McpServerReadOptions,
): Promise<McpServerIndexRead> {
  const operation = 'core.catalog.mcpServer.index.list';
  const read = await readOnDaemon(
    operation,
    async (
      session,
    ): Promise<
      McpServerIndexRead | typeof REPLY_INVALID | typeof REVISION_NOT_ADVERTISED
    > => {
      if (!offersStoredValues(session, operation)) {
        return REVISION_NOT_ADVERTISED;
      }
      let result: CatalogMcpServerIndexListResult;
      try {
        result = await session.query(operation, {
          revision: CORE_CATALOG_MCP_SERVER_STORED_VALUES_REVISION,
        });
      } catch (error) {
        if (isInvalidReply(error, session)) return REPLY_INVALID;
        throw error;
      }
      const { state } = result;
      if (state === undefined) return REPLY_INVALID;
      return {
        index: {
          version: 1,
          servers: result.servers.map(toMcpServerIndexEntry),
        },
        state,
        backfilled: result.backfilled,
        routing: result.routing,
      };
    },
    options,
  );
  if (read === REPLY_INVALID) throw readRefusal(operation, 'reply_invalid');
  if (read === REVISION_NOT_ADVERTISED) {
    throw readRefusal(operation, 'not_advertised');
  }
  if (read.backfilled) notifyDesktopInventoryChanged(['mcp_servers']);
  return read;
}

export async function readMcpServerIndexStrict(): Promise<McpServersIndexFile> {
  const read = await readMcpServerIndexFromDaemon();
  if (read.state === 'unusable') throw new McpServerIndexUnreadableError();
  return read.index;
}

export type McpDeviceIndex = () => Promise<McpServerIndexRead>;

export function deviceIndexOnce(
  options?: McpServerReadOptions,
): McpDeviceIndex {
  let read: Promise<McpServerIndexRead> | undefined;
  return () => (read ??= readMcpServerIndexFromDaemon(options));
}

export const MCP_SERVER_VIEW_READ_CONCURRENCY = 8;

export function isDaemonReadableServerId(serverId: string): boolean {
  return serverId.length <= 256 && SAFE_MCP_SERVER_ID_PATTERN.test(serverId);
}

export async function readMcpServerViewFromDaemon(
  serverId: string,
  options?: McpServerReadOptions,
): Promise<McpServerViewRead> {
  if (!isDaemonReadableServerId(serverId)) return { kind: 'missing' };
  const read = await readOnDaemon(
    'core.catalog.mcpServer.get',
    async (session): Promise<McpServerViewRead | typeof REPLY_INVALID> => {
      try {
        const file: CatalogMcpServerFileView = await session.query(
          'core.catalog.mcpServer.get',
          offersStoredValues(session, 'core.catalog.mcpServer.get')
            ? {
                serverId,
                revision: CORE_CATALOG_MCP_SERVER_STORED_VALUES_REVISION,
              }
            : { serverId },
        );
        return { kind: 'found', file };
      } catch (error) {
        const payload = payloadOf(error);
        if (payload?.code === 'core.catalog.mcpServer.notFound') {
          return { kind: 'missing' };
        }
        if (isInvalidReply(error, session)) return REPLY_INVALID;
        if (!session.signal.aborted && payload?.kind === 'invalid_argument') {
          return { kind: 'unreadable' };
        }
        throw error;
      }
    },
    options,
  );
  if (read === REPLY_INVALID) {
    throw readRefusal('core.catalog.mcpServer.get', 'reply_invalid');
  }
  return read;
}

const ROOT_COLLATION = 'en';

function mainCollation(): string {
  const tag = new Intl.Collator()
    .resolvedOptions()
    .locale.replace(/-x-.*$/i, '');
  try {
    return Intl.Collator.supportedLocalesOf([tag]).length
      ? tag
      : ROOT_COLLATION;
  } catch {
    return ROOT_COLLATION;
  }
}

export type McpServerTransportDigestRead =
  | {
      readonly kind: 'found';
      readonly digest: string;
      readonly revision: string;
    }
  | { readonly kind: 'missing' }
  | { readonly kind: 'configMissing' }
  | { readonly kind: 'unreadable' };

export async function readMcpServerTransportDigestFromDaemon(
  serverId: string,
  configId: string,
  options?: McpServerReadOptions,
): Promise<McpServerTransportDigestRead> {
  if (!isDaemonReadableServerId(serverId)) return { kind: 'missing' };
  const operation = 'core.catalog.mcpServer.transportDigest.get';
  const read = await readOnDaemon(
    operation,
    async (
      session,
    ): Promise<McpServerTransportDigestRead | typeof REPLY_INVALID> => {
      try {
        const result: CatalogMcpServerTransportDigestGetResult =
          await session.query('core.catalog.mcpServer.transportDigest.get', {
            serverId,
            configId,
            collation: mainCollation(),
          });
        return {
          kind: 'found',
          digest: result.digest,
          revision: result.revision,
        };
      } catch (error) {
        const payload = payloadOf(error);
        if (payload?.code === 'core.catalog.mcpServer.notFound') {
          return { kind: 'missing' };
        }
        if (payload?.code === 'core.catalog.mcpServer.configNotFound') {
          return { kind: 'configMissing' };
        }
        if (isCanopyInvalidResult(error)) return REPLY_INVALID;
        if (
          !session.signal.aborted &&
          (payload?.kind === 'invalid_argument' ||
            payload?.code === 'core.catalog.mcpServer.stateUnusable')
        ) {
          return { kind: 'unreadable' };
        }
        throw error;
      }
    },
    options,
    TRANSPORT_DIGEST_GRANTS,
  );
  if (read === REPLY_INVALID) throw readRefusal(operation, 'reply_invalid');
  return read;
}

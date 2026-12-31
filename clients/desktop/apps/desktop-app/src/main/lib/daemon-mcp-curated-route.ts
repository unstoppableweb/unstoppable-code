import {
  CanopyClientError,
  type CanopyClientStreamHandle,
} from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
  type CanopyDispatcherHandlerMap,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import type {
  ConfirmMcpRemovalCredentialsRequest,
  ForceMcpRemovalRequest,
  ForceMcpRemovalResult,
} from '@canopy/protocol/mcp-removal';
import {
  CATALOG_GRANTS,
  MCP_REMOVAL_GRANT,
  type CORE_CATALOG_CAPABILITY_SETUP_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_REMOVAL_INSPECT_PIN_REVISION,
  type CORE_CATALOG_MCP_REMOVAL_QUERY_DEFINITIONS,
  type CORE_CATALOG_RECOMMENDED_CONNECTORS_INSTRUCTION_DEFINITIONS,
  type CORE_CATALOG_RECOMMENDED_CONNECTORS_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CatalogMcpCuratedEventsItem,
  type CatalogMcpCuratedListResult,
  type CatalogMcpRemoteImageResolveParams,
  type CatalogRecommendedConnectorsDismissResult,
  type CatalogRecommendedConnectorsListResult,
  type CatalogSuggestedBotsHideParams,
  type CatalogSuggestedBotsHideResult,
  VAULT_LEASE_REFUSALS,
} from '@canopy/protocol/canopy-core';
import type { z } from 'zod';
import {
  daemonUnreachableReason,
  isDaemonCloudAccountMismatch,
  isElectronDaemonPreForwardRefusal,
  isElectronDaemonRefusal,
  markUnreachable,
  type ElectronDaemonSession,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { isRemoteBridgeSender } from '../remote-control/host/bridge-window';
import type {
  ELECTRON_DAEMON_DEFINITIONS,
  ElectronDaemonClient,
} from '../canopy-runtime/electron-daemon-host';
import { logMainProcessWarn } from './main-process-logging';
import { getDataDir, isSameDataRoot } from './paths';

type RemovalCandidatesHandler = CanopyDispatcherHandlerMap<
  typeof CORE_CATALOG_MCP_REMOVAL_QUERY_DEFINITIONS
>['core.catalog.mcpServer.removal.candidates'];
type RecommendedListParams = z.output<
  (typeof CORE_CATALOG_RECOMMENDED_CONNECTORS_QUERY_DEFINITIONS)['core.catalog.recommendedConnectors.list']['params']
>;
type RecommendedDismissParams = z.output<
  (typeof CORE_CATALOG_RECOMMENDED_CONNECTORS_INSTRUCTION_DEFINITIONS)['core.catalog.recommendedConnectors.dismiss']['params']
>;

export const DAEMON_MCP_CURATED_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export const DAEMON_MCP_CURATED_PEER_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export function daemonHostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function selectDaemonMcpCurated(
  platforms: Readonly<
    Record<PlatformOperatingSystem, boolean>
  > = DAEMON_MCP_CURATED_PLATFORMS,
): boolean {
  const platform = daemonHostPlatform();
  return (
    platform !== null &&
    platforms[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

export function selectDaemonMcpCuratedPeer(): boolean {
  return selectDaemonMcpCurated(DAEMON_MCP_CURATED_PEER_PLATFORMS);
}

export type McpCuratedFallbackCode =
  | 'data_root_mismatch'
  | 'daemon_unreachable'
  | 'daemon_declined';

function noteFallback(code: McpCuratedFallbackCode, reason: string): void {
  logMainProcessWarn('MCP curated catalog operation ran in process', {
    code,
    reason,
  });
}

const owner = new AbortController();
export const IN_PROCESS = Symbol('in process');

type CallerGrants = readonly CanopyCallerDescriptor['grants'][number][];

export async function onDaemonSession<T>(
  run: (session: ElectronDaemonClient) => Promise<T>,
  grants: CallerGrants,
): Promise<T | typeof IN_PROCESS> {
  getElectronDaemonHealth().setConsumerEnabled('catalog_mcp_curated', true);
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
    noteFallback('data_root_mismatch', 'another data root spelling');
    return IN_PROCESS;
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:catalog-mcp-curated',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [...grants],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  try {
    return await run(session);
  } catch (error) {
    if (isElectronDaemonPreForwardRefusal(error)) throw error;
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

function isPreEffectDecline(error: unknown): error is CanopyClientError {
  if (!(error instanceof CanopyClientError)) return false;
  return (
    isDaemonCloudAccountMismatch(error) ||
    (error.payload.code?.endsWith('.hostUnattached') ?? false) ||
    isLapsedLease(error)
  );
}

function isLapsedLease(error: CanopyClientError): boolean {
  const { kind, code, message } = error.payload;
  return (
    kind === 'not_found' &&
    code === undefined &&
    message === DAEMON_LEASE_REQUIRED_MESSAGE
  );
}

const RELAYED_WRITE_LEASE_PROOF_REVISION = 2;

function isControlPlaneLeaseRefusal(error: CanopyClientError): boolean {
  const { kind, message } = error.payload;
  return VAULT_LEASE_REFUSALS.some(
    (refusal) => refusal.kind === kind && refusal.message === message,
  );
}

const STALE_DAEMON_AMBIGUOUS_WRITE_KINDS = new Set<string>([
  'failed_precondition',
  'not_found',
  'conflict',
]);

function hasUntrustedNotSentOutcome(error: CanopyClientError): boolean {
  const { details } = error.payload;
  return (
    typeof details === 'object' &&
    details !== null &&
    !Array.isArray(details) &&
    'outcome' in details &&
    details.outcome === 'not_sent'
  );
}

export function declinedKind(error: unknown): string | null {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return payload?.kind === 'not_found' ||
    payload?.kind === 'capability_unavailable'
    ? payload.kind
    : null;
}

function uncertainCuratedWriteError(keyed: boolean): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.catalog.mcpCurated.daemonUnavailable',
    message:
      "The app's background service stopped before confirming. Try again.",
    retry: keyed ? { kind: 'same_idempotency_key' } : { kind: 'never' },
  });
}

export function daemonUnavailableError(
  retry: 'same_request' | 'never' = 'same_request',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: retry },
  });
}

export function failClosedReadFallback<T>(
  sender: { id: number },
  inProcess: () => Promise<T>,
): (outage?: boolean) => Promise<T> {
  return (outage) =>
    outage && !isRemoteBridgeSender(sender)
      ? Promise.reject(daemonUnavailableError())
      : inProcess();
}

export function daemonOutageError(): CanopyOperationError {
  return classifyError(
    daemonUnavailableError('never'),
    'external.service_unavailable',
  );
}

export function daemonUnconfirmedWriteError(): CanopyOperationError {
  return classifyError(
    new CanopyOperationError({
      kind: 'unavailable',
      message:
        'The change may have completed. Refresh to check before you try again.',
      retry: { kind: 'never' },
    }),
    'external.state_changed',
  );
}

export function daemonNotOfferedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      'Restart the app to update its background service, then try again.',
    retry: { kind: 'never' },
  });
}

const curatedPreSendOutageErrors = new WeakSet<object>();

export function isCuratedPreSendOutageError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    curatedPreSendOutageErrors.has(error)
  );
}

function curatedOutageError(
  effect: 'read' | 'write' | 'keyedWrite',
  idempotencyKey: string | undefined,
): CanopyOperationError {
  const error =
    effect !== 'keyedWrite' || idempotencyKey === undefined
      ? daemonUnavailableError(effect === 'read' ? 'same_request' : 'never')
      : new CanopyOperationError({
          kind: 'unavailable',
          message:
            "The app's background service is unavailable. Try again in a moment.",
          details: { idempotencyKey, outcome: 'not_sent' },
          retry: { kind: 'same_idempotency_key' },
        });
  curatedPreSendOutageErrors.add(error);
  return error;
}

export interface CuratedFailClosedOptions {
  readonly failClosed?: boolean;
}

const NOT_OFFERED = Symbol('not offered');

type CuratedFallbackOperation =
  | 'core.catalog.mcpServer.curated.refresh'
  | 'core.catalog.recommendedConnectors.list'
  | 'core.catalog.recommendedConnectors.dismiss'
  | 'core.catalog.suggestedBots.hide'
  | CapabilitySetupReadOperation
  | CapabilitySetupWriteOperation;

async function callDaemonOrFallback<T>(
  operation: CuratedFallbackOperation,
  grants: CallerGrants,
  run: (session: ElectronDaemonClient) => Promise<T>,
  inProcess: () => Promise<T>,
  effect: 'read' | 'write' | 'keyedWrite',
  options: CuratedFailClosedOptions & { readonly idempotencyKey?: string } = {},
): Promise<T> {
  const refuse = (reason: string): CanopyOperationError => {
    logMainProcessWarn('MCP curated catalog operation refused', {
      operation,
      reason,
    });
    return curatedOutageError(effect, options.idempotencyKey);
  };
  if (!selectDaemonMcpCuratedPeer()) {
    const platform = daemonHostPlatform();
    if (
      options.failClosed === true &&
      platform !== null &&
      DAEMON_MCP_CURATED_PEER_PLATFORMS[platform]
    )
      throw refuse('latched');
    return inProcess();
  }
  let sent = false;
  let leaseRefusalNeutralized = false;
  let answer: T | typeof IN_PROCESS | typeof NOT_OFFERED;
  try {
    answer = await onDaemonSession(async (session) => {
      if (!session.manifest.has('operations', operation)) return NOT_OFFERED;
      leaseRefusalNeutralized =
        (session.manifest.schemaRevisions?.get(operation) ?? 1) >=
        RELAYED_WRITE_LEASE_PROOF_REVISION;
      sent = true;
      return run(session);
    }, grants);
  } catch (error) {
    if (isElectronDaemonPreForwardRefusal(error)) {
      const reason = daemonUnreachableReason(error);
      if (reason !== null) {
        getElectronDaemonHealth().noteFallback('catalog_mcp_curated', reason);
        if (options.failClosed === true) throw refuse(reason);
        noteFallback('daemon_unreachable', reason);
        return inProcess();
      }
      if (options.failClosed === true) throw refuse('daemon_refused');
      throw error instanceof CanopyClientError
        ? new CanopyOperationError(error.payload, error)
        : error;
    }
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('catalog_mcp_curated', reason);
      if (sent && effect !== 'read')
        throw uncertainCuratedWriteError(effect === 'keyedWrite');
      if (options.failClosed === true) throw refuse(reason);
      noteFallback('daemon_unreachable', reason);
      return inProcess();
    }
    if (!sent && isElectronDaemonRefusal(error)) {
      if (options.failClosed === true) throw refuse('daemon_refused');
      throw error instanceof CanopyClientError
        ? new CanopyOperationError(error.payload, error)
        : error;
    }
    if (isPreEffectDecline(error)) {
      if (options.failClosed === true && isLapsedLease(error)) {
        if (effect !== 'read' && !leaseRefusalNeutralized)
          throw uncertainCuratedWriteError(effect === 'keyedWrite');
        throw refuse('lease_lapsed');
      }
      noteFallback('daemon_declined', String(error.payload.code));
      return inProcess();
    }
    if (sent && error instanceof CanopyClientError) {
      const ambiguousReply =
        isControlPlaneLeaseRefusal(error) ||
        hasUntrustedNotSentOutcome(error) ||
        (effect !== 'read' &&
          !leaseRefusalNeutralized &&
          error.payload.code === undefined &&
          STALE_DAEMON_AMBIGUOUS_WRITE_KINDS.has(error.payload.kind));
      if (ambiguousReply) {
        if (effect !== 'read')
          throw uncertainCuratedWriteError(effect === 'keyedWrite');
        if (options.failClosed === true) throw refuse('lease_fenced');
        throw daemonUnavailableError('same_request');
      }
    }
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
  if (answer === NOT_OFFERED) return inProcess();
  if (answer === IN_PROCESS) {
    if (options.failClosed === true) throw refuse('data_root_mismatch');
    return inProcess();
  }
  return answer;
}

async function callDaemonOrThrow<T>(
  grants: CallerGrants,
  run: (session: ElectronDaemonClient) => Promise<T>,
): Promise<T> {
  if (!selectDaemonMcpCurated()) throw daemonUnavailableError();
  let answer: T | typeof IN_PROCESS;
  try {
    answer = await onDaemonSession(run, grants);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('catalog_mcp_curated', reason);
      noteFallback('daemon_unreachable', reason);
      throw daemonUnavailableError();
    }
    const declined = declinedKind(error);
    if (declined !== null) {
      noteFallback('daemon_declined', declined);
      throw declined === 'capability_unavailable'
        ? daemonNotOfferedError()
        : daemonUnavailableError();
    }
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
  if (answer === IN_PROCESS) throw daemonUnavailableError();
  return answer;
}

const READ_GRANTS = [CATALOG_GRANTS.read] as const;
export const WRITE_GRANTS = [
  CATALOG_GRANTS.read,
  CATALOG_GRANTS.write,
] as const;

export function listCuratedMcpServersInDaemon(): Promise<CatalogMcpCuratedListResult> {
  return callDaemonOrThrow(READ_GRANTS, (session) =>
    session.query('core.catalog.mcpServer.curated.list', {}),
  );
}

export function refreshCuratedMcpServersInDaemon(
  inProcess: () => Promise<CatalogMcpCuratedListResult>,
): Promise<CatalogMcpCuratedListResult> {
  return callDaemonOrFallback(
    'core.catalog.mcpServer.curated.refresh',
    WRITE_GRANTS,
    (session) =>
      session.instruction('core.catalog.mcpServer.curated.refresh', {}),
    inProcess,
    'write',
  );
}

export async function resolveRemoteImageInDaemon(
  params: Pick<CatalogMcpRemoteImageResolveParams, 'url' | 'enhanced'>,
): Promise<string | null> {
  if (!params.url || params.url.length > 4096) return null;
  const result = await callDaemonOrThrow(READ_GRANTS, (session) =>
    session.query('core.catalog.mcpServer.remoteImage.resolve', {
      url: params.url,
      ...(params.enhanced !== undefined ? { enhanced: params.enhanced } : {}),
    }),
  );
  return result.dataUrl;
}

export function listRecommendedConnectorsInDaemon(
  params: RecommendedListParams,
  expectedCloudAccountId: string,
  inProcess: () => Promise<CatalogRecommendedConnectorsListResult>,
): Promise<CatalogRecommendedConnectorsListResult> {
  return callDaemonOrFallback(
    'core.catalog.recommendedConnectors.list',
    READ_GRANTS,
    (session) =>
      session.query('core.catalog.recommendedConnectors.list', params, {
        metadata: { expectedCloudAccountId },
      }),
    inProcess,
    'read',
    { failClosed: true },
  );
}

export function dismissRecommendedConnectorInDaemon(
  params: RecommendedDismissParams,
  expectedCloudAccountId: string,
  inProcess: () => Promise<CatalogRecommendedConnectorsDismissResult>,
): Promise<CatalogRecommendedConnectorsDismissResult> {
  return callDaemonOrFallback(
    'core.catalog.recommendedConnectors.dismiss',
    WRITE_GRANTS,
    (session) =>
      session.instruction('core.catalog.recommendedConnectors.dismiss', {
        ...params,
        _meta: { ...params._meta, expectedCloudAccountId },
      }),
    inProcess,
    'keyedWrite',
    { failClosed: true, idempotencyKey: params._meta.idempotencyKey },
  );
}

export async function hideSuggestedBotInDaemon(
  params: CatalogSuggestedBotsHideParams & { expectedAccountId: string },
  inProcess: () => Promise<CatalogSuggestedBotsHideResult>,
  options: CuratedFailClosedOptions = {},
): Promise<CatalogSuggestedBotsHideResult> {
  try {
    return await callDaemonOrFallback(
      'core.catalog.suggestedBots.hide',
      WRITE_GRANTS,
      (session) =>
        session.instruction('core.catalog.suggestedBots.hide', {
          ...params,
          _meta: {
            ...params._meta,
            expectedCloudAccountId: params.expectedAccountId,
          },
        }),
      inProcess,
      'keyedWrite',
      { ...options, idempotencyKey: params._meta.idempotencyKey },
    );
  } catch (error) {
    if (
      error instanceof CanopyOperationError &&
      error.payload.code === 'core.catalog.mcpCurated.daemonUnavailable'
    ) {
      const { kind, message, retry } = error.payload;
      throw new CanopyOperationError({ kind, message, retry }, error);
    }
    throw error;
  }
}

export type CapabilitySetupReadOperation =
  | keyof typeof CORE_CATALOG_CAPABILITY_SETUP_QUERY_DEFINITIONS
  | 'core.catalog.recommendedConnectors.candidates'
  | 'core.catalog.recommendedConnectors.organization.list';

type DaemonDefinitions = typeof ELECTRON_DAEMON_DEFINITIONS;

export type CapabilitySetupReadParams<O extends CapabilitySetupReadOperation> =
  z.output<DaemonDefinitions['queries'][O]['params']>;

function asClientError(error: unknown): unknown {
  if (!(error instanceof CanopyOperationError)) return error;
  const clientError = new CanopyClientError(error.payload);
  if (curatedPreSendOutageErrors.has(error))
    curatedPreSendOutageErrors.add(clientError);
  return clientError;
}

export async function readCapabilitySetupInDaemon<
  O extends CapabilitySetupReadOperation,
>(
  operation: O,
  params: CapabilitySetupReadParams<O>,
  expectedCloudAccountId: string,
  inProcess: () => Promise<unknown>,
  options: CuratedFailClosedOptions = {},
): Promise<unknown> {
  try {
    return await callDaemonOrFallback<unknown>(
      operation,
      READ_GRANTS,
      (session) =>
        session.query(operation, params, {
          metadata: { expectedCloudAccountId },
        }),
      inProcess,
      'read',
      options,
    );
  } catch (error) {
    throw asClientError(error);
  }
}

export type CapabilitySetupWriteOperation =
  | 'core.catalog.organizationDefaults.update'
  | 'core.catalog.projectSetup.update'
  | 'core.catalog.recommendedConnectors.projects.update';

export type CapabilitySetupWriteParams<
  O extends CapabilitySetupWriteOperation,
> = z.input<DaemonDefinitions['instructions'][O]['params']>;

export async function writeCapabilitySetupInDaemon<
  O extends CapabilitySetupWriteOperation,
>(
  operation: O,
  params: CapabilitySetupWriteParams<O> & {
    readonly _meta: { readonly idempotencyKey: string };
  },
  expectedCloudAccountId: string,
  inProcess: () => Promise<unknown>,
  options: CuratedFailClosedOptions = {},
): Promise<unknown> {
  try {
    return await callDaemonOrFallback<unknown>(
      operation,
      WRITE_GRANTS,
      (session) =>
        session.instruction(operation, {
          ...params,
          _meta: { ...params._meta, expectedCloudAccountId },
        }),
      inProcess,
      'keyedWrite',
      { ...options, idempotencyKey: params._meta.idempotencyKey },
    );
  } catch (error) {
    throw asClientError(error);
  }
}

type RemovalInspectionHandler = CanopyDispatcherHandlerMap<
  typeof CORE_CATALOG_MCP_REMOVAL_QUERY_DEFINITIONS
>['core.catalog.mcpServer.removal.inspect'];

export function inspectRemovalInDaemon(
  serverId: string,
  signal?: AbortSignal,
): Promise<Awaited<ReturnType<RemovalInspectionHandler>>> {
  const operation = 'core.catalog.mcpServer.removal.inspect';
  return callDaemonOrThrow(READ_GRANTS, (session) =>
    session.query(
      operation,
      (session.manifest.schemaRevisions?.get(operation) ?? 1) >=
        CORE_CATALOG_MCP_REMOVAL_INSPECT_PIN_REVISION
        ? { serverId, revision: CORE_CATALOG_MCP_REMOVAL_INSPECT_PIN_REVISION }
        : { serverId },
      signal ? { signal } : undefined,
    ),
  );
}

const REMOVAL_GRANTS = [CATALOG_GRANTS.read, MCP_REMOVAL_GRANT] as const;

type ForcedRemovalOperation =
  | 'core.catalog.mcpServer.removal.force'
  | 'core.catalog.mcpServer.removal.confirmCredentials';

function forcedRemovalRefusal(error: CanopyClientError): CanopyOperationError {
  const { kind, code, message, retry } = error.payload;
  if (
    retry.kind === 'never' &&
    (code === undefined || code === 'core.catalog.mcpServer.removalUnavailable')
  )
    return new CanopyOperationError(error.payload, error);
  return new CanopyOperationError({ kind, message, retry: { kind: 'never' } });
}

async function callForcedRemoval(
  operation: ForcedRemovalOperation,
  serverId: string,
  run: (session: ElectronDaemonClient) => Promise<ForceMcpRemovalResult>,
  admit?: () => Promise<boolean>,
): Promise<ForceMcpRemovalResult> {
  if (!selectDaemonMcpCuratedPeer()) {
    getElectronDaemonHealth().setConsumerEnabled('catalog_mcp_curated', true);
    throw daemonOutageError();
  }
  let sent = false;
  let answer:
    | ForceMcpRemovalResult
    | typeof IN_PROCESS
    | 'not_offered'
    | 'refused';
  try {
    answer = await onDaemonSession(async (session) => {
      if (!session.manifest.has('operations', operation)) return 'not_offered';
      if (admit && !(await admit())) return 'refused';
      sent = true;
      return run(session);
    }, REMOVAL_GRANTS);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('catalog_mcp_curated', reason);
      logMainProcessWarn('MCP forced removal refused: daemon unavailable', {
        operation,
        reason,
        sent,
      });
      throw sent ? daemonUnconfirmedWriteError() : daemonOutageError();
    }
    if (isPreEffectDecline(error)) throw daemonOutageError();
    if (declinedKind(error) === 'capability_unavailable' && !sent)
      throw daemonNotOfferedError();
    if (error instanceof CanopyClientError) throw forcedRemovalRefusal(error);
    throw sent ? daemonUnconfirmedWriteError() : daemonOutageError();
  }
  if (answer === IN_PROCESS) throw daemonOutageError();
  if (answer === 'not_offered') throw daemonNotOfferedError();
  if (answer === 'refused')
    return {
      serverId,
      status: 'refused',
      custody: false,
      credentials: false,
      index: 'pending',
      code: 'state_changed',
    };
  return answer;
}

export function forceRemovalInDaemon(
  request: ForceMcpRemovalRequest,
  admit?: () => Promise<boolean>,
): Promise<ForceMcpRemovalResult> {
  const forceOperation = 'core.catalog.mcpServer.removal.force';
  return callForcedRemoval(
    forceOperation,
    request.serverId,
    (session) =>
      session.instruction(forceOperation, {
        serverId: request.serverId,
        mode: request.mode,
        ...(request.finishUninstall ? { finishUninstall: true } : {}),
        ...(request.inspectedState !== undefined
          ? { inspectedState: request.inspectedState }
          : { recoveryId: request.recoveryId }),
      }),
    admit,
  );
}

export function confirmRemovalCredentialsInDaemon(
  request: ConfirmMcpRemovalCredentialsRequest,
  admit?: () => Promise<boolean>,
): Promise<ForceMcpRemovalResult> {
  const confirmOperation = 'core.catalog.mcpServer.removal.confirmCredentials';
  return callForcedRemoval(
    confirmOperation,
    request.serverId,
    (session) =>
      session.instruction(confirmOperation, {
        serverId: request.serverId,
        recoveryId: request.recoveryId,
      }),
    admit,
  );
}

export function listRemovalCandidatesInDaemon(
  params: Parameters<RemovalCandidatesHandler>[0],
): ReturnType<RemovalCandidatesHandler> {
  return callDaemonOrThrow(READ_GRANTS, (session) =>
    session.query('core.catalog.mcpServer.removal.candidates', params),
  );
}

interface CuratedEventsClient {
  readonly signal: AbortSignal;
  openStream(
    name: 'core.catalog.mcpServer.curated.events',
    params: { cursor: null },
  ): Promise<CanopyClientStreamHandle<CatalogMcpCuratedEventsItem, unknown>>;
}

export interface DaemonMcpCuratedEventsSession {
  readonly client: CuratedEventsClient;
  readonly lease: Pick<
    ElectronDaemonSession<ElectronDaemonClient>['lease'],
    'state'
  >;
}

export type DaemonMcpCuratedEventListener = (
  event: CatalogMcpCuratedEventsItem,
) => void;

export interface DaemonMcpCuratedEventsSource {
  observe(session: DaemonMcpCuratedEventsSession): void;
  subscribe(listener: DaemonMcpCuratedEventListener): () => void;
  close(): void;
}

export function createDaemonMcpCuratedEventsSource(): DaemonMcpCuratedEventsSource {
  const sessions = new Set<DaemonMcpCuratedEventsSession>();
  const listeners = new Set<DaemonMcpCuratedEventListener>();
  const settled = new WeakSet<CuratedEventsClient>();
  let attached: { client: CuratedEventsClient; close(): void } | null = null;
  let opening: CuratedEventsClient | null = null;
  let closed = false;

  const publish = (event: CatalogMcpCuratedEventsItem): void => {
    for (const listener of Array.from(listeners)) {
      try {
        listener(event);
      } catch {}
    }
  };

  const liveClient = (
    session: DaemonMcpCuratedEventsSession,
  ): CuratedEventsClient | null => {
    try {
      const { state } = session.lease;
      if (state === 'failed' || state === 'released') {
        sessions.delete(session);
        return null;
      }
      if (state !== 'active') return null;
      const { client } = session;
      return client.signal.aborted || settled.has(client) ? null : client;
    } catch {
      sessions.delete(session);
      return null;
    }
  };

  const detach = (client: CuratedEventsClient): void => {
    if (attached?.client !== client) return;
    const current = attached;
    attached = null;
    current.close();
    ensure();
  };

  const open = (client: CuratedEventsClient): void => {
    opening = client;
    void client
      .openStream('core.catalog.mcpServer.curated.events', { cursor: null })
      .then(
        (handle) => {
          opening = null;
          if (closed || client.signal.aborted) {
            handle.close();
            if (!closed) ensure();
            return;
          }
          const lost = (): void => detach(client);
          client.signal.addEventListener('abort', lost, { once: true });
          let unsubscribe = (): void => undefined;
          attached = {
            client,
            close: (): void => {
              client.signal.removeEventListener('abort', lost);
              unsubscribe();
              handle.close();
            },
          };
          unsubscribe = handle.onFrame((frame) => {
            if (attached?.client !== client) return;
            if (frame.kind === 'item') {
              publish(frame.item);
              return;
            }
            settled.add(client);
            detach(client);
          });
        },
        () => {
          opening = null;
          if (!client.signal.aborted) settled.add(client);
          ensure();
        },
      );
  };

  function ensure(): void {
    if (closed || opening) return;
    if (attached) {
      if (!attached.client.signal.aborted) return;
      detach(attached.client);
    }
    for (const session of Array.from(sessions)) {
      const client = liveClient(session);
      if (!client) continue;
      open(client);
      return;
    }
  }

  return {
    observe(session): void {
      if (closed) return;
      for (const earlier of Array.from(sessions)) liveClient(earlier);
      sessions.add(session);
      ensure();
    },
    subscribe(listener): () => void {
      listeners.add(listener);
      ensure();
      return () => {
        listeners.delete(listener);
      };
    },
    close(): void {
      closed = true;
      sessions.clear();
      const current = attached;
      attached = null;
      current?.close();
      listeners.clear();
    },
  };
}

let eventsSource: DaemonMcpCuratedEventsSource | undefined;

export function getDaemonMcpCuratedEvents(): DaemonMcpCuratedEventsSource {
  eventsSource ??= createDaemonMcpCuratedEventsSource();
  return eventsSource;
}

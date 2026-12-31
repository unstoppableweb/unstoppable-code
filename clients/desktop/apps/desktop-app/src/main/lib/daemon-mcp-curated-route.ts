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

/**
 * Electron main's daemon route for MCP curated catalog, remote logo resolution,
 * device MCP removal discovery, inspection and forced removal, recommended
 * connectors, and the curated change stream. Forced removal and its confirm
 * step (CAN-10223) are sent on main's own peer session and never run in process:
 * see `forceRemovalInDaemon`.
 * Both plain reads / the curated events stream
 * (`CATALOG_GRANTS.read` only) and proven-peer writes / authenticated
 * recommended-connector reads (`CATALOG_GRANTS.write` /
 * `DAEMON_RECOMMENDED_CONNECTORS_PEER_GRANT`) are selected on macOS, Linux,
 * and Windows. Curated list, remote image and removal reads fail closed:
 * an unselected host, a latched or unreachable daemon, another data root, a
 * closed session or a lapsed lease (`not_found`) throw retryable `unavailable`,
 * and a daemon that doesn't offer the operation (`capability_unavailable`)
 * throws `capability_unavailable` with `retry: never`. These errors carry no
 * operation code, so main's dispatcher passes them through. Data roots match
 * as real paths, or as one directory by device and inode; case is never
 * folded by name (`isSameDataRoot`).
 * Removal reads take every caller main's dispatcher admitted (it already
 * required `CATALOG_GRANTS.read`): both the daemon's and main's handler ignore
 * the caller, and main's session asks with that grant only. A fallback route
 * runs in process only before anything can have been sent (CAN-9911): on an
 * unselected host, a latched or unreachable daemon, another data root, an
 * operation the session does not advertise (an attached non-proven peer), or
 * an explicit pre-effect decline: a `*.hostUnattached` code, a lapsed lease,
 * or `*.accountMismatch` (the daemon's cloud account is not main's). Any other
 * daemon error is surfaced, and an instruction whose session drops mid-call
 * answers typed `unavailable` instead of running again in process. With
 * `failClosed` (this computer's own windows, CAN-9913) a daemon outage runs
 * nothing in process: a latched or unreachable daemon, a read's dropped
 * session, a lapsed lease or another data root answer a code-free
 * `unavailable` (`curatedOutageError`). The hand-backs (unselected host,
 * unadvertised operation, `*.hostUnattached`, `*.accountMismatch`) still run
 * in process.
 */

type RemovalCandidatesHandler = CanopyDispatcherHandlerMap<
  typeof CORE_CATALOG_MCP_REMOVAL_QUERY_DEFINITIONS
>['core.catalog.mcpServer.removal.candidates'];
type RecommendedListParams = z.output<
  (typeof CORE_CATALOG_RECOMMENDED_CONNECTORS_QUERY_DEFINITIONS)['core.catalog.recommendedConnectors.list']['params']
>;
type RecommendedDismissParams = z.output<
  (typeof CORE_CATALOG_RECOMMENDED_CONNECTORS_INSTRUCTION_DEFINITIONS)['core.catalog.recommendedConnectors.dismiss']['params']
>;

/**
 * Plain read and event stream routes (`CATALOG_GRANTS.read` only): selected on
 * macOS, Linux, and Windows.
 */
export const DAEMON_MCP_CURATED_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/**
 * Proven desktop-peer routes (`CATALOG_GRANTS.write` or
 * `DAEMON_RECOMMENDED_CONNECTORS_PEER_GRANT`, granted only when
 * `peer && window === null`): selected on macOS, Linux, and Windows.
 * An attached desktop without a proven peer falls back in process cleanly.
 */
export const DAEMON_MCP_CURATED_PEER_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/** The host platform, or null where it is unknown. Shared by the catalog and MCP daemon routes. */
export function daemonHostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/** Reads only local state: a selected host and the daemon not latched unreachable. */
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

/** Selection predicate for proven-peer catalog writes and recommended-connector ops. */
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

/**
 * The daemon refused before any effect, so the call may run in process: an
 * explicit `*.hostUnattached` code, a lapsed lease, or an account mismatch.
 * A bare `capability_unavailable` / `not_found` / `permission_denied` may come
 * from the cloud after the daemon sent the call, and is never replayed.
 */
function isPreEffectDecline(error: unknown): error is CanopyClientError {
  if (!(error instanceof CanopyClientError)) return false;
  return (
    isDaemonCloudAccountMismatch(error) ||
    (error.payload.code?.endsWith('.hostUnattached') ?? false) ||
    isLapsedLease(error)
  );
}

/** The daemon's code-free lapsed-lease refusal, answered before dispatch. */
function isLapsedLease(error: CanopyClientError): boolean {
  const { kind, code, message } = error.payload;
  return (
    kind === 'not_found' &&
    code === undefined &&
    message === DAEMON_LEASE_REQUIRED_MESSAGE
  );
}

/**
 * Relayed write schema revision advertising that core-daemon neutralizes
 * spoofed control-plane lease refusals, forged pre-effect codes, and untrusted
 * `not_sent` outcome claims from hosted replies (CAN-9913).
 */
const RELAYED_WRITE_LEASE_PROOF_REVISION = 2;

/**
 * Any control-plane lease refusal message (with or without a code). After
 * dispatch, a genuine daemon fence or a spoofed hosted reply matching these
 * strings must never surface as a definite 404/409 on a write.
 */
function isControlPlaneLeaseRefusal(error: CanopyClientError): boolean {
  const { kind, message } = error.payload;
  return VAULT_LEASE_REFUSALS.some(
    (refusal) => refusal.kind === kind && refusal.message === message,
  );
}

/**
 * Uncoded error kinds a stale daemon (schemaRevision < 2) can emit after
 * stripping a forged pre-effect code from a hosted reply, or without
 * neutralizing a hosted spoof; documented domain 404/409 errors carry codes.
 */
const STALE_DAEMON_AMBIGUOUS_WRITE_KINDS = new Set<string>([
  'failed_precondition',
  'not_found',
  'conflict',
]);

/** Untrusted `details.outcome: 'not_sent'` carried on a wire error payload. */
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

/** A lapsed lease (`not_found`), or a daemon without the operation. */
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

/** An instruction's daemon session dropped after it may have been sent. */
function uncertainCuratedWriteError(keyed: boolean): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.catalog.mcpCurated.daemonUnavailable',
    message:
      "The app's background service stopped before confirming. Try again.",
    retry: keyed ? { kind: 'same_idempotency_key' } : { kind: 'never' },
  });
}

/*
 * The fail-closed errors below carry no operation code. Each operation's error
 * schema declares only its own codes, and main's dispatcher answers a handler
 * error outside that schema with `internal`, which would lose the kind, the
 * retry and the message. Declaring new codes would change the operations'
 * error schemas, so the kind, retry and message carry the classification.
 */

/**
 * The daemon can't answer now. `retry` is `same_request` for a read; an
 * instruction that is never replayed (idempotency `none`) passes `never`, the
 * only retry its error schema allows. Shared by the catalog and MCP daemon
 * routes.
 */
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

/**
 * A catalog read's in-process fallback for an IPC sender (CAN-9913 PR 7.11v):
 * for this computer's own windows a daemon outage the route reports (latched,
 * unreachable, session dropped, lease lapsed) refuses as unavailable with
 * nothing read in process; Remote Control bridge senders keep the in-process
 * read.
 */
export function failClosedReadFallback<T>(
  sender: { id: number },
  inProcess: () => Promise<T>,
): (outage?: boolean) => Promise<T> {
  return (outage) =>
    outage && !isRemoteBridgeSender(sender)
      ? Promise.reject(daemonUnavailableError())
      : inProcess();
}

/**
 * A daemon outage refused before anything was sent (CAN-9913 7.11ap): code
 * free, retry `never` and classified, so IPC presents the service's outage,
 * never a defect. Shared by the MCP server and forced-removal routes.
 */
export function daemonOutageError(): CanopyOperationError {
  return classifyError(
    daemonUnavailableError('never'),
    'external.service_unavailable',
  );
}

/**
 * A write whose session dropped after the send (CAN-9913 7.11ap): it may
 * have been applied, so it is never replayed and presents refresh-first
 * copy. Shared by the MCP server and forced-removal routes.
 */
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

/**
 * The daemon doesn't offer the operation: an older or newer daemon than this
 * app, so asking again in this session can't succeed. Shared by the catalog
 * and MCP daemon routes.
 */
export function daemonNotOfferedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      'Restart the app to update its background service, then try again.',
    retry: { kind: 'never' },
  });
}

const curatedPreSendOutageErrors = new WeakSet<object>();

/**
 * True only for errors minted locally by Electron main's fail-closed pre-send
 * refusal (`curatedOutageError`). A hosted or remote `unavailable` error
 * carrying `details.outcome: 'not_sent'` is never in this set.
 */
export function isCuratedPreSendOutageError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    curatedPreSendOutageErrors.has(error)
  );
}

/**
 * A fail-closed caller's daemon outage (CAN-9913): code free, so the
 * operation's error schema passes it through. A read retries the same
 * request; a keyed write nothing has sent retries with its own key.
 */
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

/** A window caller's daemon outage refuses instead of running in process. */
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

/**
 * Proven-peer routes. `effect`: an instruction (`write`, `keyedWrite`) never
 * runs again in process once it may have been sent.
 */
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
    // A selected host that isn't served is a latched daemon: an outage.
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
      // A non-proven peer is not served the peer operations: run in process
      // before sending anything.
      if (!session.manifest.has('operations', operation)) return NOT_OFFERED;
      leaseRefusalNeutralized =
        (session.manifest.schemaRevisions?.get(operation) ?? 1) >=
        RELAYED_WRITE_LEASE_PROOF_REVISION;
      sent = true;
      return run(session);
    }, grants);
  } catch (error) {
    // The session proxy rejected the outbound call before `Reflect.apply`
    // (closed lifetime or W5 recovery hold): nothing was forwarded on the wire.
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
    // `electronDaemonRefusal()` before `sent` (acquisition budget/hold/backoff).
    if (!sent && isElectronDaemonRefusal(error)) {
      if (options.failClosed === true) throw refuse('daemon_refused');
      throw error instanceof CanopyClientError
        ? new CanopyOperationError(error.payload, error)
        : error;
    }
    if (isPreEffectDecline(error)) {
      if (options.failClosed === true && isLapsedLease(error)) {
        // Only a daemon advertising schemaRevision >= 2 proves hosted
        // control-plane/outcome spoofs are neutralized; any stale daemon
        // (even with the same buildVersion) stays uncertain on writes.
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

/** Fail closed: never runs in process. */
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
  // Not a resolvable image: answer no image without asking the daemon.
  if (!params.url || params.url.length > 4096) return null;
  const result = await callDaemonOrThrow(READ_GRANTS, (session) =>
    session.query('core.catalog.mcpServer.remoteImage.resolve', {
      url: params.url,
      ...(params.enhanced !== undefined ? { enhanced: params.enhanced } : {}),
    }),
  );
  return result.dataUrl;
}

/**
 * Lists through the daemon bound to `expectedCloudAccountId`, the account main
 * labels the result with: the daemon refuses before any cloud call when its
 * credential is another account's, and the list runs in process (CAN-9911).
 */
export function listRecommendedConnectorsInDaemon(
  params: RecommendedListParams,
  expectedCloudAccountId: string,
  inProcess: () => Promise<CatalogRecommendedConnectorsListResult>,
  options: CuratedFailClosedOptions = {},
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
    options,
  );
}

/** Dismisses through the daemon bound to `expectedCloudAccountId` (CAN-9911). */
export function dismissRecommendedConnectorInDaemon(
  params: RecommendedDismissParams,
  expectedCloudAccountId: string,
  inProcess: () => Promise<CatalogRecommendedConnectorsDismissResult>,
  options: CuratedFailClosedOptions = {},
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
    { ...options, idempotencyKey: params._meta.idempotencyKey },
  );
}

/**
 * A member's suggested-Bot Hide through the daemon bound to
 * `expectedAccountId` (CAN-9911): the daemon refuses before any cloud call
 * when its credential is another account's, and the Hide runs in process.
 * Until the daemon holds the signed-in account (CAN-6997 activation), it
 * answers `hostUnattached` and the Hide runs in process.
 */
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
    // The Hide's error schema has no curated-route code: keep the kind,
    // retry and message, which carry the classification.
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

/** The organization capability setup reads core-daemon relays (CAN-9911). */
export type CapabilitySetupReadOperation =
  | keyof typeof CORE_CATALOG_CAPABILITY_SETUP_QUERY_DEFINITIONS
  | 'core.catalog.recommendedConnectors.candidates'
  | 'core.catalog.recommendedConnectors.organization.list';

/** The daemon client's own definitions, so each relay is a typed dispatch. */
type DaemonDefinitions = typeof ELECTRON_DAEMON_DEFINITIONS;

export type CapabilitySetupReadParams<O extends CapabilitySetupReadOperation> =
  z.output<DaemonDefinitions['queries'][O]['params']>;

/** A daemon refusal as the callers' own web core `CanopyClientError`. */
function asClientError(error: unknown): unknown {
  if (!(error instanceof CanopyOperationError)) return error;
  const clientError = new CanopyClientError(error.payload);
  if (curatedPreSendOutageErrors.has(error))
    curatedPreSendOutageErrors.add(clientError);
  return clientError;
}

/**
 * An organization capability setup read through the daemon bound to
 * `expectedCloudAccountId`, the signed-in account main reads it for
 * (CAN-9911). The daemon relays it to the web core, which keeps every
 * membership and admin check; main asks in process only when the daemon
 * declined before sending anything. The caller parses the answer.
 */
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

/** The organization-admin writes core-daemon relays (CAN-9911). */
export type CapabilitySetupWriteOperation =
  | 'core.catalog.organizationDefaults.update'
  | 'core.catalog.projectSetup.update'
  | 'core.catalog.recommendedConnectors.projects.update';

export type CapabilitySetupWriteParams<
  O extends CapabilitySetupWriteOperation,
> = z.input<DaemonDefinitions['instructions'][O]['params']>;

/**
 * A keyed organization-admin write through the daemon bound to
 * `expectedCloudAccountId` (CAN-9911). The web core keeps the admin, editor
 * and revision checks. Main runs it in process only when the daemon declined
 * before sending; once it may have been sent, a lost answer is an unknown
 * outcome retried with the same idempotency key, never run again here.
 */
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

/**
 * Asks for revision 2 (the force-preparation pin) only from a daemon that
 * advertises it (protocol rule 5). An older daemon answers without a pin, and
 * main then refuses to register a preparation token. The caller bounds the
 * whole call; `signal` also cancels the request once it is on the wire.
 */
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

/**
 * A daemon refusal passes through only when it fits forced removal's error
 * schema (retry `never`, no code or `removalUnavailable`); main's dispatcher
 * would answer anything else as `internal`.
 */
function forcedRemovalRefusal(error: CanopyClientError): CanopyOperationError {
  const { kind, code, message, retry } = error.payload;
  if (
    retry.kind === 'never' &&
    (code === undefined || code === 'core.catalog.mcpServer.removalUnavailable')
  )
    return new CanopyOperationError(error.payload, error);
  return new CanopyOperationError({ kind, message, retry: { kind: 'never' } });
}

/**
 * Forced removal on main's peer session, fail closed (CAN-10223, q-69):
 * nothing runs in process. Every error fits the force error schema: a
 * latched or unreachable daemon, another data root or a lapsed lease before
 * the send is the service's outage with nothing sent; a daemon that does not
 * offer the operation (older, or an unproven peer) asks for a restart; a
 * reply lost after the send is an unconfirmed write, never replayed.
 * `admit`, when given, is main's last check after session setup: false
 * refuses with `state_changed` and nothing sent. It must not throw, or the
 * refusal would read as an outage.
 */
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

/** Call 1: prepare (or resume) the receipt and take custody. */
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

/** The confirm step, after main cleared the server's sign-ins. */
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

// ---------------------------------------------------------------------------
// Daemon MCP curated / removal events stream bridge for Electron main window
// pushes (`sendToAllWindows`). Follows `daemon-execution-status.ts`: rides
// live daemon sessions and never starts or leases a daemon on its own.
// ---------------------------------------------------------------------------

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
      } catch {
        // A failing listener never blocks delivery to others.
      }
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

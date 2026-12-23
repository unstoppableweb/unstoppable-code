import { randomUUID } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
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
  CORE_CATALOG_MCP_SERVER_STORED_VALUES_REVISION,
  CatalogMcpServerSaveParamsSchema,
  CoreWorkspaceContextInstanceSnapshotSchema,
  McpServerDetectedSelectionsSchema,
  SAFE_MCP_SERVER_ID_PATTERN,
  type McpOAuthLogin,
  type McpOAuthLoginResult,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CatalogMcpServerAccountToolsDiscoverResult,
  type CatalogMcpServerConfigSetEnabledResult,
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
  type CatalogMcpServerStatusEntry,
  type CatalogMcpServerTestConnectionResult,
  type CatalogMcpServerToolsCacheEntry,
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

/**
 * Electron main's MCP server lifecycle operations on the daemon (CAN-3166
 * S11a). Device-local registry reads, status list, tools cache reads, and
 * standalone detected-server listing route to the daemon on macOS, Linux, and
 * Windows.
 *
 * Device MCP config writes (`save`, `delete` with its `delete.plan`,
 * `config.setEnabled`) run only on the daemon, for every caller: this
 * computer's windows, Remote Control bridge windows and main with no sender
 * (CAN-10242 W2b, q-69, q-73). They require `core.catalog.write`
 * (`DAEMON_MCP_SERVER_WRITE_CALLER_GRANTS`, granted only to the launching
 * desktop's proven peer). Nothing runs in process: a write the daemon can't
 * serve refuses through `writeRefusal`. A latched or unreachable daemon,
 * another data folder or a lease refused at admission is the outage; an
 * older daemon without the operation or revision, a desktop that is not the
 * proven peer, or a decline is not offered. A write whose reply is lost after
 * the send, or that was admitted and got no answer (the lease fence,
 * `internal`, a cancel), refuses refresh-first as unconfirmed, unless a fresh
 * save's read-only confirm finds it applied. While W5 recovery holds, every
 * unserved write is the outage. A data root spelled differently (a symlink,
 * a trailing separator) is the same folder and routes to the daemon.
 *
 * Probes (`health.check`, `connection.test`) also route on all three: the
 * daemon reads the user's PATH (on Windows the Machine then User registry
 * PATH, CAN-5920 q-27) and spawns servers with the allowlisted child env and
 * a pinned PATHEXT (CAN-9911). For this computer's own windows (`windowCall`,
 * CAN-9913 7.11ap) a latched or unreachable daemon (a session that closed
 * before the send included), or a read's reply lost after the send, refuses
 * as the background service's outage with nothing run in process; an
 * unconfirmed probe refuses refresh-first. Remote Control and other unflagged
 * callers of the read and probe helpers keep the in-process fallback for
 * those (CAN-10733). A call the transport did not forward (its session closed
 * first, or the session proxy refused it) sent nothing: it is answered as at
 * acquire, never as a lost reply. A probe whose reply is lost after the send,
 * or whose lease expires while it runs, is never replayed in process.
 *
 * Main's own MCP readers (CAN-10371) use the `read…FromDaemon` seam below,
 * which never reads the files in process: an outage, another data folder or
 * a lapsed lease refuses with `daemonOutageError()`, and a host or daemon
 * that doesn't offer the read refuses with `daemonNotOfferedError()`. A
 * reply that fails its schema (`internal`) refuses as not offered too: it is
 * a protocol limit, never a malformed file, so it never reads as
 * `unreadable`. The seam asks for schema revision 2 of `get` and `index.list`,
 * whose replies carry every value a saved server holds
 * (`MCP_SERVER_STORED_VALUE_MAX`), so a valid saved server doesn't reach it.
 * A daemon that doesn't advertise revision 2 is not offered `index.list`: it
 * lists an unusable index as empty, without a `state`. Its `get` is sent
 * without a revision, and a value past the revision-1 bounds fails its schema.
 * Account-handler probes and account tools discovery (CAN-10372) route to
 * the daemon, which reaches the Cloud MCP proxy on its own credential; they
 * never run in process: wherever they would, they refuse as the outage
 * (another data folder, a lapsed lease, an unreachable daemon) or as not
 * offered (an older daemon without `accountTools.discover`, a decline).
 * OAuth starts use the same proven peer. The local OAuth callback listener
 * and credentials, proxy and harness-install paths (S12) stay in Electron main.
 */

/** Which hosts route MCP server read operations to the daemon. */
export const DAEMON_MCP_SERVER_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/**
 * Which hosts route MCP server write operations (`save`, `delete`) to the
 * daemon. CAN-9911: Windows main is the spawned daemon's proven peer (CAN-5771
 * D19), which the daemon grants `DAEMON_MCP_SERVER_WRITE_CALLER_GRANTS`.
 */
export const DAEMON_MCP_SERVER_WRITE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/**
 * Which hosts route MCP server health-check and connection-test probes to the
 * daemon. CAN-9911: on Windows the daemon looks commands up on the user's
 * registry PATH with the pinned `.COM;.EXE;.BAT;.CMD` (CAN-5920 q-27), and
 * spawns with `shell: false` as main does, so a `.cmd` launch fails or
 * succeeds the same way on both sides.
 */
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
  // A config write never runs in process (CAN-10242 W2b); reads and probes may.
  logMainProcessWarn(
    UNANSWERED_AS_UNCONFIRMED.has(operation)
      ? 'MCP server write not served by the daemon'
      : 'MCP server operation ran in process',
    { operation, code, reason },
  );
}

/**
 * A daemon outage refused for a window (CAN-9913 7.11ap): code-free and
 * classified, so IPC presents the service's outage, never a defect. Nothing
 * changed: refused before the send, or a read.
 */
const outage = daemonOutageError;

/**
 * A window save, delete or probe whose session dropped after the send and
 * that reconciliation could not confirm (CAN-9913 7.11ap): it may have been
 * applied, so the same code-free unavailable (retry never) presents
 * refresh-first copy, never "try again".
 */
const unconfirmedWrites = new WeakSet<object>();

function unconfirmedWrite(): CanopyOperationError {
  const error = daemonUnconfirmedWriteError();
  unconfirmedWrites.add(error);
  return error;
}

/**
 * A write sent without a usable reply, outside a window: it may have been
 * applied, so it is never replayed in process (CAN-9911).
 */
function droppedBeforeConfirming(operation: string): Error {
  const error = new Error(
    `Core daemon connection dropped before confirming ${operation}; reload and retry.`,
  );
  unconfirmedWrites.add(error);
  return error;
}

/**
 * True for the route's own "may have been applied" refusal of a sent write
 * (CAN-10242), so a flow can report it with its own effects-unknown code.
 */
export function isUnconfirmedMcpServerWrite(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && unconfirmedWrites.has(error)
  );
}

const owner = new AbortController();

/** Why a call was not sent to the daemon (CAN-10371). */
export type McpServerInProcessReason =
  | 'platform'
  | 'unreachable'
  | 'data_root'
  | 'not_advertised'
  | 'declined_lease'
  | 'declined_capability'
  | 'declined_permission';

/**
 * Not sent because the service is unavailable to this app (T1): another data
 * folder or a lapsed lease, as `callForcedRemoval` treats them, or an
 * unreachable daemon. Callers that never run in process refuse these as the
 * outage, and the rest as not offered.
 */
function isOutageReason(reason: McpServerInProcessReason): boolean {
  return (
    reason === 'data_root' ||
    reason === 'declined_lease' ||
    reason === 'unreachable'
  );
}

/** A call that stays in process; a class so a session proxy is never probed. */
class InProcess {
  constructor(readonly reason: McpServerInProcessReason) {}
}

type McpServerRouteGrant = CanopyCallerDescriptor['grants'][number];

/**
 * Further operations a flow sends on the same session, each with the
 * minimum schema revision it needs (1 for any).
 */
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

/** A read's deadline passed while it acquired a session, waited for a slot or a retry. */
class ReadDeadlinePassed extends Error {}

/**
 * `acquire()` unless `deadline` aborts first (CAN-10371). The connection setup
 * is shared with other callers, so it keeps running; a late session is
 * dropped and a late failure goes to `onLateFailure`.
 */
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
): Promise<ElectronDaemonClient | InProcess> {
  getElectronDaemonHealth().setConsumerEnabled('mcp_servers', true);
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  // The daemon's root is a realpath; main's may be reached through a link.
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
    !session.manifest.has('operations', operation) ||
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

/**
 * A flow's own answer: a main-side step's failure (a scope check, a recovery
 * record, a token clear) or a typed removal failure. It is thrown as is,
 * never read as a daemon refusal or outage that could run the flow again in
 * process, nor as a lost reply once the session drops.
 */
class McpLocalStepError extends Error {
  constructor(readonly failure: unknown) {
    super('MCP server flow step failed.');
    this.name = 'McpLocalStepError';
  }
}

/**
 * The session closed while the call waited its turn (the caller's server
 * lease or scope check), so the client would refuse it unsent: a pre-send
 * outage, never a lost reply.
 */
class McpSessionClosedBeforeSend extends Error {
  constructor() {
    super('MCP server daemon session closed before the send.');
    this.name = 'McpSessionClosedBeforeSend';
  }
}

/**
 * A removal flow's read (the delete plan, or the workspace context its scope
 * fence names) lost its reply as the flow's first daemon step: nothing was
 * written, so it answers as a session closed before the send.
 */
class McpReadReplyLost extends Error {
  constructor(readonly reason: BackgroundServiceUnreachableReason) {
    super('MCP server removal read reply was lost.');
    this.name = 'McpReadReplyLost';
  }
}

/** Sends unless the session closed while the call waited its turn. */
function sendOnOpenSession<R>(
  session: ElectronDaemonClient,
  send: () => Promise<R>,
): Promise<R> {
  // No await between this check and the send.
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

/** A removal's scope changed before its delete; nothing changed. */
function scopeChangedError(): McpDeleteScopeChangedError {
  return classifyError(
    new McpDeleteScopeChangedError(),
    'external.state_changed',
  );
}

/** The core's scope fence refused the delete before any write (CAN-10242). */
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

/**
 * Refusals that prove the daemon never ran the call: no lease at admission,
 * an older daemon (capability_unavailable), or a missing grant
 * (permission_denied). A lease that expires after admission ("The client lease
 * expired.") may follow a probe or write that already ran, so it is thrown as
 * is and never replayed in process (CAN-9911).
 */
function declinedFallbackReason(
  error: unknown,
): 'capability_unavailable' | 'permission_denied' | 'lease_not_found' | null {
  const payload = payloadOf(error);
  if (!payload) return null;
  if (payload.kind === 'capability_unavailable') return payload.kind;
  if (payload.kind === 'permission_denied') return payload.kind;
  // Only the pre-admission refusal (a not_found) carries this message.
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

/**
 * An admitted write's failure that is not its operation's answer: the lease
 * fence, a reply the dispatcher rejected (`internal`), or a cancel, deadline
 * or outcome-unknown abort while the handler ran. The write may have
 * committed, so it counts as a lost reply (CAN-10242).
 */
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

/**
 * CAN-10242's writers. The probes keep CAN-9911's answer, the fence's own
 * error thrown as is.
 */
const UNANSWERED_AS_UNCONFIRMED = new Set<string>([
  'core.catalog.mcpServer.save',
  'core.catalog.mcpServer.delete',
  'core.catalog.mcpServer.refs.rewriteScope',
  'core.catalog.mcpServer.config.setEnabled',
]);

/** A sent call's failure with a dropped session marked as a lost connection. */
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

/**
 * W5 recovery holds the data root (CAN-9912): a write neither reaches the
 * daemon nor runs in process. Reads keep their fallback.
 */
function heldForRecovery(grants: readonly McpServerRouteGrant[]): boolean {
  return (
    grants === WRITE_GRANTS &&
    getElectronDaemonHealth().getHold() === 'recovery'
  );
}

/**
 * A daemon that answered nothing before the send refuses as the outage
 * instead of running in process: for this computer's window (CAN-9913
 * 7.11ap), and for a write under W5 recovery.
 */
function refusesInProcess(
  grants: readonly McpServerRouteGrant[],
  options?: McpServerCallOptions,
): boolean {
  return options?.windowCall === true || heldForRecovery(grants);
}

/**
 * Whether the transport guarantees the call never reached the daemon: the
 * session closed before the send, or the session proxy refused it unforwarded
 * (a closed lifetime or the W5 recovery hold).
 */
function notForwarded(error: unknown): boolean {
  return (
    error instanceof McpSessionClosedBeforeSend ||
    isElectronDaemonPreForwardRefusal(error)
  );
}

/**
 * A failure before anything reached the daemon (at acquire, a call that was
 * not forwarded, or a removal flow's first read whose reply was lost). An
 * unreachable daemon runs in process (true), or is the outage where
 * `refusesInProcess`. A service refusal (a hold, backoff or busy budget, or a
 * session the pool closed unforwarded) is the caller's own answer (false), or
 * the outage for a write under W5 recovery.
 */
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

/** The document and state a toggle's `stateUnusable` refusal names. */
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
  // Kept typed: stable IPC presents its code with login copy (CAN-10372).
  if (payload.code === MCP_ACCOUNT_SIGN_IN_REQUIRED_CODE) return error;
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
  // The definition is still stored, so the server is not reported unlinked.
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

/**
 * Pure eligibility predicate for routing health/connection probes to the core
 * daemon. An account-handler HTTP server always routes (CAN-10372): the
 * daemon probes it through the Cloud MCP proxy on its own credential and
 * never presents a local OAuth token there, and main writes its tools-cache
 * entry under main's own fingerprint. Any other configuration with a stored
 * local OAuth credential (even under `provider` or `authToken`) stays on
 * Electron so OAuth credentials never leave main and `tools-cache.json`
 * fingerprints carry the matching `oauthRevision`.
 */
export function isMcpServerDaemonProbeEligible(input: {
  readonly type: 'command' | 'http';
  readonly handler: 'canopy' | 'provider' | 'account' | undefined;
  readonly hasConfig: boolean;
  readonly oauthRevision: string | undefined;
}): boolean {
  if (input.type === 'http' && input.handler === 'account') return true;
  if (input.hasConfig && input.oauthRevision !== 'missing') return false;
  return true;
}

/**
 * The daemon operation that marks account-handler probing through the Cloud
 * MCP proxy (CAN-10372). An older daemon would probe the raw upstream with no
 * credential, so account probes are sent only to a daemon that offers it.
 */
export const MCP_ACCOUNT_PROBE_MARKER_OPERATION =
  'core.catalog.mcpServer.accountTools.discover';

interface RunOnDaemonOptions<T> {
  /**
   * Wraps only the daemon call, never the caller's own steps: a save holds
   * its assigned id's server lease around it.
   */
  readonly serializeDaemonCall?: (fn: () => Promise<T>) => Promise<T>;
  /**
   * Runs inside `serializeDaemonCall`, just before the send: a failure
   * refuses as thrown and sends nothing (the caller's scope check).
   */
  readonly beforeSend?: () => Promise<void>;
  /**
   * Runs before `serializeDaemonCall`, given the session: a failure refuses
   * as thrown and sends nothing.
   */
  readonly beforeTurn?: (session: ElectronDaemonClient) => Promise<void>;
  /**
   * Invoked when the daemon connection drops AFTER a mutation was sent.
   * Returning a defined value answers with the already-persisted mutation
   * instead of an unconfirmed write.
   */
  readonly reconcileAfterSendFailure?: () => Promise<T | undefined>;
  /**
   * This computer's own window: an outage refuses, nothing runs in process
   * (CAN-9913 7.11ap).
   */
  readonly windowCall?: boolean;
  /**
   * A read's deadline: session acquisition rejects with
   * `ReadDeadlinePassed` once it aborts, and nothing is sent.
   */
  readonly deadline?: AbortSignal;
  /** Further operations and revisions the daemon must offer, or in process. */
  readonly requires?: SessionRequirements;
  /**
   * A marker operation the daemon must offer, else the call isn't sent; its
   * absence is logged as a missing marker, not a missing operation.
   */
  readonly alsoRequires?: string;
}

/** The IPC caller kind the window ops pass through (CAN-9913 7.11ap). */
export interface McpServerCallOptions {
  readonly windowCall?: boolean;
}

/** A call the daemon served, or why it stays in process (CAN-10371). */
type DaemonRoute<T> =
  | { readonly served: true; readonly value: T }
  | { readonly served: false; readonly reason: McpServerInProcessReason };

/**
 * Sends one call to the daemon, or says why it was not sent. Callers pick the
 * in-process behaviour; no callback ever receives the reason positionally.
 */
async function routeOnDaemon<T>(
  operation: string,
  grants: readonly McpServerRouteGrant[],
  platforms: McpServerPlatforms,
  call: (session: ElectronDaemonClient) => Promise<T>,
  options?: RunOnDaemonOptions<T>,
): Promise<DaemonRoute<T>> {
  if (!isPlatformSelected(platforms)) {
    if (options?.windowCall && routes(platforms)) {
      // Latched: keep Try again tracked, then refuse.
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
        ),
      options?.deadline,
      // The read already refused, but the outage still latches health.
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
    // A step that changed nothing keeps saying so once unwrapped, so its
    // caller can drop a receipt it just saved.
    if (error instanceof McpLocalStepError)
      throw removalChangedNothing(error)
        ? withNoEffects(error.failure)
        : error.failure;
    const { error: wrapped, unreachable } = afterSend(session, error);
    const reason =
      error instanceof McpReadReplyLost ? error.reason : unreachable;
    // Nothing was sent, or only a read whose reply was lost: as at acquire,
    // never a lost reply.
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
      // A probe outside a window (it starts servers and writes
      // tools-cache.json) may still be running in the daemon after a
      // post-send `daemon_unreachable` / `connection_lost` failure, so it is
      // never replayed in process and never runs twice (CAN-9911). Writes
      // always pass `windowCall`.
      if (grants === WRITE_GRANTS) throw droppedBeforeConfirming(operation);
      return { served: false, reason: 'unreachable' };
    }
    const declined = declinedFallbackReason(wrapped);
    if (declined !== null) {
      noteFallback(operation, 'daemon_declined', declined);
      return { served: false, reason: DECLINED_REASONS[declined] };
    }
    // The daemon is reachable, so health is not noted; the write may have run.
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
  // Every in-process run, whatever led to it, refuses a write under recovery.
  admitInProcess(grants);
  // Called with no arguments: helpers pass real functions here by name.
  return { value: await inProcess(), servedByDaemon: false };
}

/** Refuses an in-process run as the outage while W5 recovery holds. */
function admitInProcess(grants: readonly McpServerRouteGrant[]): void {
  if (heldForRecovery(grants)) throw outage();
}

/**
 * Why a device MCP write was not sent, as the refusal it answers (CAN-10242
 * W2b): nothing runs in process. Another data folder, a lease refused at
 * admission or an unreachable daemon is the outage, as is anything while W5
 * recovery holds. An older daemon, a desktop that isn't the proven peer, a
 * decline or an unknown host is not offered, classified as `readRefusal`
 * classifies it so IPC presents the service as unavailable, not a defect.
 */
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

/** A device MCP write's value from the daemon, or its refusal. */
function servedWrite<T>(operation: string, route: DaemonRoute<T>): T {
  if (!route.served) throw writeRefusal(operation, route.reason);
  return route.value;
}

const READ_GRANTS = [CATALOG_GRANTS.read] as const;
const WRITE_GRANTS = [CATALOG_GRANTS.read, CATALOG_GRANTS.write] as const;
/**
 * Account tools discovery spends the daemon's Cloud credential, so it takes
 * the mcpAccount reads' grant, held only by this proven peer (CAN-10372).
 */
const ACCOUNT_DISCOVER_GRANTS = [CATALOG_GRANTS.mcpAccountRead] as const;

/** No sign-in state is minted locally if the peer cannot answer. */
export async function startMcpOAuthLoginInDaemon(
  probe: McpOAuthLogin['probe'],
): Promise<McpOAuthLoginResult> {
  const reply = await routeOnDaemon<McpOAuthLoginResult>(
    'core.catalog.mcpServer.oauthLogin.start',
    WRITE_GRANTS,
    DAEMON_MCP_SERVER_WRITE_PLATFORMS,
    (session) =>
      session.instruction('core.catalog.mcpServer.oauthLogin.start', { probe }),
    { windowCall: true },
  );
  if (!reply.served) throw daemonNotOfferedError();
  return reply.value;
}

export type DesktopMcpServerStatusConfig =
  McpServerStatusEntry['configs'][number] & {
    readonly secureStorageFailure?: SecureStorageFailure;
  };

// LIST_STATUS forwards the 'ipc' projection to the renderer. Reserve 'main'
// for a future main-process consumer of the v1 secureStorageFailure extension.
// No production caller needs that metadata yet.
export function projectDesktopMcpServerStatusConfig(
  config: CatalogMcpServerStatusEntry['configs'][number],
  target: 'main' | 'ipc',
): DesktopMcpServerStatusConfig {
  const secureStorageFailure =
    target === 'main' ? getSecureStorageFailure(config) : null;
  return {
    configId: config.configId,
    authStatus: config.authStatus,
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

export function listMcpServerStatusesInDaemon(
  inProcess: () => Promise<McpServerStatusEntry[]>,
  options?: McpServerCallOptions,
): Promise<{
  readonly value: McpServerStatusEntry[];
  readonly servedByDaemon: boolean;
}> {
  return runOnDaemon<McpServerStatusEntry[]>(
    'core.catalog.mcpServer.status.list',
    READ_GRANTS,
    DAEMON_MCP_SERVER_READ_PLATFORMS,
    async (session) => {
      const result = await session.query(
        'core.catalog.mcpServer.status.list',
        {},
      );
      return result.statuses.map(
        (entry: CatalogMcpServerStatusEntry): McpServerStatusEntry => ({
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
        }),
      );
    },
    inProcess,
    options,
  );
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

/**
 * Saves a device server on the daemon (CAN-10242 W2b); see `writeRefusal`.
 * Params that fail the daemon's schema refuse as `invalid_argument`,
 * nothing sent.
 */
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

/** Never replay a chat write in Electron, including after a lost reply. */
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

/** What a delete would remove now (`core.catalog.mcpServer.delete.plan`). */
export interface McpServerDeletePlan {
  readonly source: CatalogMcpServerLeafIdentity | null;
}

/** The daemon steps of one removal flow, sent on one session. */
export interface McpServerRemovalDaemon {
  plan(): Promise<McpServerDeletePlan>;
  delete(precondition: CatalogMcpServerDeletePrecondition): Promise<void>;
}

/** Runs a main-side step between daemon steps; see `McpLocalStepError`. */
export type McpServerRemovalLocalStep = <R>(
  step: () => Promise<R>,
) => Promise<R>;

/** `core.workspace.context.get` revision 2 carries the context's `instanceId`. */
const CONTEXT_GET_INSTANCE_REVISION = 2;

/**
 * A project-owner fence on a daemon without delete revision 3: an older
 * background service, refused as the outage before anything is sent.
 */
function ownerFenceNotOffered(): McpLocalStepError {
  logMainProcessWarn('MCP server delete refused unsent', {
    operation: 'core.catalog.mcpServer.delete',
    reason: 'owner_fence_not_advertised',
  });
  return new McpLocalStepError(outage());
}

/**
 * One device MCP removal on the daemon (CAN-10242): `delete.plan` and delete
 * revision 2 on one session, with main's steps (a scope check, a recovery
 * record, the sign-in clear) between them through `local`. A daemon that
 * offers neither, or a first step it declines, refuses through
 * `writeRefusal` before anything is written; nothing runs in process (W2b).
 * A delete whose scope names an agent's project owner, on a daemon that
 * offers revision 2 but not 3, refuses as the outage before the flow,
 * nothing sent or run. A later step that never reached the daemon (its
 * session closed first, or the session proxy refused it unforwarded) refuses
 * unsent (`daemon_unreachable`). A read whose reply is lost (the plan, or the
 * context the scope fence names) wrote nothing, so it answers as a session
 * closed before its send: the first step's outage, never an unconfirmed
 * write. A delete that may have run (a lost reply, the lease fence, a
 * code-free failure) after another step of its flow is the flow's
 * effects-unknown removal failure; alone it is the unconfirmed write any
 * write here answers.
 */
export async function removeMcpServerInDaemon<T>(
  serverId: string,
  flow: (
    daemon: McpServerRemovalDaemon,
    local: McpServerRemovalLocalStep,
  ) => Promise<T>,
  options?: {
    /** Runs right before each daemon step's send. */
    readonly beforeSend?: () => Promise<void>;
    /**
     * The scope `beforeSend` just checked. Right after it, the delete reads
     * the core's workspace context (`core.workspace.context.get` revision 2)
     * on the same session, refuses unsent unless it holds main's checked
     * revision, runs `beforeSend` again after that read (a failure is the
     * scope refusal, unsent), and fences the delete to it: the core refuses
     * `scope_changed` in its disk turn if its context moved since. A scope
     * with a `project` needs delete revision 3, which carries it: a daemon
     * that offers only revision 2 refuses as the outage, nothing sent.
     */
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
      /** The core's context as the delete's fence names it; a read only. */
      const readScopeFence = async (
        scope: McpDeleteScope,
        first: boolean,
      ): Promise<CatalogMcpServerDeleteScopeFence> => {
        // Only revision 3 carries a `project`; never sent unfenced, or as a
        // revision the daemon can't serve. Unsent, so it changed nothing.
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
          // Unsent: the step's own pre-send rule.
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
        // Nothing was written, as when main's own plan read failed.
        if (!context.success)
          throw new McpLocalStepError(
            new McpOrdinaryRemovalError(
              'preflight',
              'none',
              'preflight_unavailable',
            ),
          );
        // The core must hold the revision main just checked: a switch or
        // sync that reached it since, or has not yet, refuses unsent.
        if (context.data.revision !== scope.revision)
          throw new McpLocalStepError(scopeChangedError());
        // An agent's calling project owner, checked by the core against the
        // project's manifest in its disk turn right before its first write.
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
        /** This step's failure, thrown as the flow answers it. */
        function stepFailed(error: unknown): never {
          if (
            error instanceof McpLocalStepError ||
            error instanceof McpReadReplyLost
          )
            throw error;
          const { unreachable } = afterSend(session, error);
          // Nothing sent. At the first step that is runOnDaemon's pre-send
          // rule; after it, the flow's earlier steps stand.
          if (notForwarded(error)) {
            if (first) throw error;
            if (unreachable !== null) noteUnreachable(operation, unreachable);
            throw new McpOrdinaryRemovalError(
              'preflight',
              'none',
              'daemon_unreachable',
            );
          }
          // Forced removal's rule (CAN-10223): a delete sent after another
          // flow step answers a typed failure or is unconfirmed, never a
          // plain error.
          const isPlan = operation === 'core.catalog.mcpServer.delete.plan';
          // The plan only reads, so a lost reply wrote nothing: as a session
          // closed before this step's send.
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
          // A delete's outages and lost replies: runOnDaemon's post-send
          // handling.
          if (
            !isPlan &&
            (unconfirmed ||
              session.signal.aborted ||
              daemonUnreachableReason(error) !== null)
          )
            throw error;
          // The core's scope fence refused at its commit: nothing changed,
          // as main's own scope check refuses.
          if (isDelete && isScopeChangedRefusal(error))
            throw new McpLocalStepError(scopeChangedError());
          if (declinedFallbackReason(error) !== null) {
            // Nothing ran. Before the first step that is `writeRefusal`'s
            // not offered; after it, the flow's earlier steps stand.
            if (first) throw error;
            throw new McpOrdinaryRemovalError(
              'preflight',
              'none',
              'daemon_declined',
            );
          }
          const translated = translateDomainError(operation, error);
          // The plan only reads: any other failure changed nothing, as main's
          // own plan read reported it (`preflight_unavailable`).
          if (isPlan && !(translated instanceof McpOrdinaryRemovalError))
            throw new McpOrdinaryRemovalError(
              'preflight',
              'none',
              'preflight_unavailable',
            );
          // After another flow step, a delete answers a typed removal failure
          // or its effects are unknown; never a generic error.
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
            // The scope can move while the context read is in flight, before
            // the core syncs to it: checked again right before the send. Its
            // refusal drops a fresh receipt only while the caller's authority
            // still holds; one that lost it can't write the receipt store.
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
          // Never sent, or declined before it ran: changed nothing, whatever
          // the step answers (CAN-10242).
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
      // An agent's delete fences its calling project's owner (CAN-10242). A
      // daemon without revision 3 could commit it after an owner transfer,
      // so it refuses as the outage before anything is sent or taken, and a
      // resume keeps its receipt.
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
                    // Only revision 3 carries a fence's `project`.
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
        // A typed removal failure is the flow's answer, never a lost reply.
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

/**
 * The window's delete, which removes whatever is stored (no precondition).
 * Main clears the server's sign-ins after a confirmed delete (CAN-10242). It
 * needs delete revision 2, which answers `unlinkFailed` while the definition
 * is still stored: an older daemon is not offered (W2b).
 */
export async function deleteMcpServerInDaemon(serverId: string): Promise<void> {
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
    },
  );
  servedWrite(operation, route);
}

/**
 * Turns one device config on or off in one locked daemon turn (CAN-10242).
 * The value is whether the config's state changed.
 */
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

/** An account-handler probe (CAN-10372): it never runs in process. */
export interface McpServerProbeCallOptions extends McpServerCallOptions {
  readonly account?: {
    /** The account main is signed in as, when it knows one. */
    readonly expectedCloudAccountId: string | undefined;
  };
}

/**
 * Why an account probe or account tools discovery was not sent, as the
 * refusal it answers (CAN-10372), as the read seam maps it (T1). Latched
 * health is `platform` for a caller other than a window (every platform
 * routes probes), so it is the outage here.
 */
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

/**
 * D1's refusal minted by main (CAN-10372): signed out, an account probe or
 * discovery is not sent, as the daemon refuses an unbound one. Sending it
 * unbound would let a daemon that resolves another handler probe the raw
 * upstream; a bound one refuses that instead.
 */
function accountSignInRequiredError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: MCP_ACCOUNT_SIGN_IN_REQUIRED_CODE,
    message: ACCOUNT_MCP_SIGN_IN_MESSAGE,
    retry: { kind: 'never' },
  });
}

/** Refuses an unbound account call just before its send (see above). */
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

/**
 * A probe on the daemon. An account-handler probe is sent only to a daemon
 * that offers the account marker, and refuses wherever another probe would
 * run in process (CAN-10372).
 */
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

/**
 * An account-handler probe that reached main's in-process body, which never
 * probes it (CAN-10372). An index read that refuses refuses first, with the
 * read seam's outage or not-offered answer (CAN-10371), so only a binding
 * that changed between the route's read and the body's gets here: the daemon
 * just answered, and a retry routes the probe.
 */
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

/**
 * A catchall key on an account probe's reply: the daemon dropped its health
 * because the credential it probed with was replaced, even by a new sign-in
 * of the same account, which main can't see (CAN-10372).
 */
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
  /** The daemon dropped this account probe's result; main drops it too. */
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
  /** The account connection a daemon-served account test probed. */
  readonly accountConnectionId?: string;
  /** That connection's settings revision, as the daemon read them. */
  readonly accountConnectionRevision?: string;
  /** The daemon dropped this account probe's result; main drops it too. */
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
      // Catchall keys: the daemon names an account route's connection and
      // the settings revision it probed.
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

/**
 * One account connection's live tools through the daemon's Cloud MCP proxy
 * access (CAN-10372). Never in process: an outage or a daemon that doesn't
 * offer it refuses.
 */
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

// ---------------------------------------------------------------------------
// Main's never-in-process read seam (CAN-10371)
// ---------------------------------------------------------------------------

export type McpServerIndexState = CatalogMcpServerIndexState;

export type McpServerIndexRoutingRow = CatalogMcpServerIndexRoutingRow;

export interface McpServerIndexRead {
  readonly index: McpServersIndexFile;
  readonly state: McpServerIndexState;
  readonly backfilled: boolean;
  /**
   * A `presentation` index's routing fields for every stored row, in file
   * order, including rows `index` leaves out; `undefined` otherwise.
   */
  readonly routing: readonly McpServerIndexRoutingRow[] | undefined;
}

export type McpServerViewRead =
  | { readonly kind: 'found'; readonly file: McpServerFileView }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unreadable' };

/** The device index exists but can't be read or parsed (`state: 'unusable'`). */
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
  // Another data folder or a lapsed lease is the service being unavailable
  // to this app, as `callForcedRemoval` treats them; anything else not sent,
  // or a reply that fails its schema, means this app and its service don't
  // agree on the read. Only a restart can fix that, so IPC presents it as
  // the background service being unavailable, as the Agent sharing bridge
  // does (CAN-10595).
  const error =
    reason === 'refused' ||
    reason === 'deadline' ||
    (reason !== 'reply_invalid' && isOutageReason(reason))
      ? daemonOutageError()
      : classifyError(
          daemonNotOfferedError(),
          'external.background_service_unavailable',
        );
  readRefusals.add(error);
  if (reason === 'reply_invalid') replyInvalidRefusals.add(error);
  return error;
}

/**
 * True for the seam's own refusals (an outage or a read not offered), so a
 * best-effort caller can tell "couldn't ask" from a domain answer.
 */
export function isMcpServerReadRefusal(error: unknown): boolean {
  return typeof error === 'object' && error !== null && readRefusals.has(error);
}

/**
 * True for a refusal of a reply that failed its schema: this app and its
 * service disagree on the reply, which is neither an outage nor a malformed
 * file.
 */
export function isMcpServerReplyInvalidRefusal(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    replyInvalidRefusals.has(error)
  );
}

const LOCAL_REFUSAL = Symbol('local refusal');

/** A read past its deadline, refused (and logged) once the route returns. */
const DEADLINE_REFUSAL = Symbol('deadline refusal');

/** A reply that failed its schema, refused once the read returns. */
const REPLY_INVALID = Symbol('reply invalid');

function isInvalidReply(
  error: unknown,
  session: ElectronDaemonClient,
): boolean {
  return !session.signal.aborted && payloadOf(error)?.kind === 'internal';
}

/**
 * The control plane's fence on an admitted call whose lease ended before the
 * reply (`LEASE_FENCED` in the daemon's control plane). A read has no effect
 * to confirm, so each is the service being unavailable to this app.
 */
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

/**
 * Main's seam reads in flight at once, across every caller: well under the
 * 128 active requests of the session main's other routes share.
 */
export const MCP_SERVER_READ_MAX_IN_FLIGHT = 16;

/** Retries of a read the daemon refused for capacity, before it refuses. */
export const MCP_SERVER_READ_CAPACITY_RETRIES = 2;

/**
 * How long one seam read may take, session acquisition, slot wait and
 * capacity retries included, before it refuses as the outage: main's other
 * daemon reads use 30 s too.
 */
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
      // Already granted: the slot is ours and released by the caller.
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
  // The slot passes straight to the next waiter.
  if (next) next();
  else readsInFlight -= 1;
}

/**
 * Runs `call` in a read slot. Past `signal` the caller gets
 * `ReadDeadlinePassed` at once, but the slot stays taken until `call`
 * settles: the daemon counts the request as active until its handler ends.
 * A leaf: `call` never makes another seam read, so waiting can't deadlock.
 */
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
  // A grant can land in the turn the deadline passes: send nothing then.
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

/**
 * How to treat a capacity refusal: `null` for any other error, `'refuse'`
 * when the daemon says not to retry it, else the delay before the retry.
 */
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

/**
 * Aborts after {@link MCP_SERVER_READ_DEADLINE_MS}, or when `batch` does;
 * `done` clears the timer.
 */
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

/** Seam read options (CAN-10371). */
export interface McpServerReadOptions {
  /**
   * A caller's deadline over several reads: a read refuses as the outage
   * once it aborts, as at its own deadline.
   */
  readonly signal?: AbortSignal;
}

/**
 * Runs one read on the daemon and never in process: every path that would
 * fall back throws the typed refusal instead (q-69). Reads share a
 * process-wide limit, and a capacity refusal is retried, then refused as an
 * outage, never passed on as an answer. A read not answered by its deadline
 * refuses as the outage too; its call keeps its slot until the daemon answers
 * or the session ends.
 */
async function readOnDaemon<T>(
  operation: string,
  call: (session: ElectronDaemonClient) => Promise<T>,
  options?: McpServerReadOptions,
): Promise<T> {
  const deadline = readDeadline(options?.signal);
  try {
    return await readOnDaemonBy(operation, call, deadline.signal);
  } finally {
    deadline.done();
  }
}

async function readOnDaemonBy<T>(
  operation: string,
  call: (session: ElectronDaemonClient) => Promise<T>,
  deadline: AbortSignal,
): Promise<T> {
  let route: DaemonRoute<T | typeof LOCAL_REFUSAL | typeof DEADLINE_REFUSAL>;
  try {
    route = await routeOnDaemon<
      T | typeof LOCAL_REFUSAL | typeof DEADLINE_REFUSAL
    >(
      operation,
      READ_GRANTS,
      DAEMON_MCP_SERVER_READ_PLATFORMS,
      async (session) => {
        for (let attempt = 0; ; attempt += 1) {
          try {
            return await withReadSlot(() => call(session), deadline);
          } catch (error) {
            // The call itself keeps running, and holds its slot, until it
            // settles; its late reply is dropped.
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
                // Lost while waiting: never send on the dead session; the
                // route refuses it as an outage.
                if (session.signal.aborted) throw error;
                continue;
              }
              return LOCAL_REFUSAL;
            }
            // A hold or backoff the session proxy refused before forwarding
            // is untagged, and so is the daemon answering `unavailable`
            // (busy or draining); routeOnDaemon would present either as a
            // bare Error. A lease fenced after admission would reach it as a
            // plain Error through domain translation.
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
    // routeOnDaemon's windowCall paths mint the outage; a read's domain
    // errors reach here as plain Errors (translateDomainError).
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

/** A daemon without the revision a read needs: nothing was sent. */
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

/**
 * The device index from the daemon's `index.list` revision 2, with how it was
 * read. Throws the outage or not-offered refusal; never reads the file.
 */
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
      // Revision 2 always says how it read the index; without that, an
      // unusable index would pass as an empty one.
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

/**
 * {@link readMcpServerIndexFromDaemon} for callers that must fail, never
 * list empty: an `unusable` index throws {@link McpServerIndexUnreadableError}.
 * A `presentation` index lists its salvaged rows.
 */
export async function readMcpServerIndexStrict(): Promise<McpServersIndexFile> {
  const read = await readMcpServerIndexFromDaemon();
  if (read.state === 'unusable') throw new McpServerIndexUnreadableError();
  return read.index;
}

/** The device index for one invocation; see {@link deviceIndexOnce}. */
export type McpDeviceIndex = () => Promise<McpServerIndexRead>;

/**
 * The device index read once, on first use, for one invocation (a plugin
 * resolution, a detected list, a package's requirements). A refusal stays
 * refused for that invocation, so a caller never half-reads a batch.
 */
export function deviceIndexOnce(
  options?: McpServerReadOptions,
): McpDeviceIndex {
  let read: Promise<McpServerIndexRead> | undefined;
  return () => (read ??= readMcpServerIndexFromDaemon(options));
}

/**
 * Per-server `get` reads one caller keeps in flight at once, so a large
 * selection leaves room for others under {@link MCP_SERVER_READ_MAX_IN_FLIGHT}.
 */
export const MCP_SERVER_VIEW_READ_CONCURRENCY = 8;

/** Whether `serverId` can name a device server file the daemon reads. */
export function isDaemonReadableServerId(serverId: string): boolean {
  return serverId.length <= 256 && SAFE_MCP_SERVER_ID_PATTERN.test(serverId);
}

/**
 * One device server's redacted view from the daemon's lock-free `get`:
 * `missing` for an id no device file can have or no file, `unreadable` for a
 * malformed or unreadable file (`invalid_argument`). Throws the outage or
 * not-offered refusal, which includes a reply that fails its schema.
 */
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

/**
 * The daemon's cached tools for one device server configuration, matched
 * against its current source. Throws the outage or not-offered refusal.
 */
export function readMcpServerToolsFromDaemon(
  serverId: string,
  configId: string,
  oauthRevision: string | undefined,
): Promise<McpServerToolsCacheEntry | null> {
  return readOnDaemon(
    'core.catalog.mcpServer.tools.get',
    async (session): Promise<McpServerToolsCacheEntry | null> => {
      const result = await session.query('core.catalog.mcpServer.tools.get', {
        serverId,
        configId,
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
  );
}

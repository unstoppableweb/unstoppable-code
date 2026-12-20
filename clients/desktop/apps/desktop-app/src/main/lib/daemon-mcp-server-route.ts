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
  CORE_CATALOG_MCP_SERVER_DELETE_REVISION,
  CORE_CATALOG_MCP_SERVER_STORED_VALUES_REVISION,
  CatalogMcpServerSaveParamsSchema,
  McpServerDataViewSchema,
  McpServerDetectedSelectionsSchema,
  SAFE_MCP_SERVER_ID_PATTERN,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CatalogMcpServerConfigSetEnabledResult,
  type CatalogMcpServerDetectedListResult,
  type CatalogMcpServerDetectedSelections,
  type CatalogMcpServerFileView,
  type CatalogMcpServerHealthCheckResult,
  type CatalogMcpServerIndexEntry,
  type CatalogMcpServerIndexListResult,
  type CatalogMcpServerIndexRoutingRow,
  type CatalogMcpServerIndexState,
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
import { McpOrdinaryRemovalError } from '../mcp/config-removal-service';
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
 * Windows. CAN-10242 adds the config toggle, which carries main's toggle
 * writes, and sends the window's delete as revision 2 to a daemon that
 * offers it. Writes (`save`, `delete`, `config.setEnabled`) require
 * `core.catalog.write`
 * (`DAEMON_MCP_SERVER_WRITE_CALLER_GRANTS`, granted only to the launching
 * desktop's proven peer) and also route on all three; an attached desktop that
 * is not the proven peer is not offered them and stays in process before the
 * send. Probes (`health.check`, `connection.test`) also route on all three:
 * the daemon reads the user's PATH (on Windows the Machine then User registry
 * PATH, CAN-5920 q-27) and spawns servers with the allowlisted child env and a
 * pinned PATHEXT (CAN-9911). For this computer's own windows (`windowCall`,
 * CAN-9913 7.11ap) a latched or unreachable daemon (a session that closed
 * before the send included), or a read's reply lost
 * after the send, refuses as the background service's outage with nothing run
 * in process; an unconfirmed save, delete or probe refuses refresh-first. Remote Control and other unflagged callers of the IPC-facing helpers keep
 * the in-process fallback for those. A call the transport did not forward
 * (its session closed first, or the session proxy refused it) sent nothing:
 * it is answered as at acquire, never as a lost reply. While W5 recovery
 * holds, a write never runs in process: wherever it would have, or the
 * service refused it unsent, it refuses as the outage for every caller. A
 * save, delete or probe whose reply is lost after the send, or whose lease
 * expires while it runs, is never replayed in process. Otherwise, for those
 * helpers, another data folder, a lease refused at admission, an older daemon
 * without the operation or a declined call runs in process; a data root
 * spelled differently (a symlink, a trailing separator) is the same folder
 * and routes to the daemon.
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
 * Account/OAuth/proxy/harness-install paths (S12) stay in Electron main.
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
  logMainProcessWarn('MCP server operation ran in process', {
    operation,
    code,
    reason,
  });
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

/** A call that stays in process; a class so a session proxy is never probed. */
class InProcess {
  constructor(readonly reason: McpServerInProcessReason) {}
}

type McpServerRouteGrant = CanopyCallerDescriptor['grants'][number];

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
  if (!session.manifest.has('operations', operation)) {
    noteFallback(operation, 'daemon_declined', 'operation_not_advertised');
    return new InProcess('not_advertised');
  }
  return session;
}

/**
 * A flow's own answer: a main-side step's failure (here the caller's scope
 * check before the send). It is thrown as is, never read as a daemon refusal
 * or outage that could run the flow again in process, nor as a lost reply
 * once the session drops.
 */
class McpLocalStepError extends Error {
  constructor(readonly failure: unknown) {
    super('MCP server flow step failed.');
    this.name = 'McpLocalStepError';
  }
}

/**
 * The session closed while the call waited its turn (the caller's disk queue
 * or scope check), so the client would refuse it unsent: a pre-send outage,
 * never a lost reply.
 */
class McpSessionClosedBeforeSend extends Error {
  constructor() {
    super('MCP server daemon session closed before the send.');
    this.name = 'McpSessionClosedBeforeSend';
  }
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
 * CAN-10242's writers. Save and the probes keep CAN-9911's answer, the
 * fence's own error thrown as is, until W2b.
 */
const UNANSWERED_AS_UNCONFIRMED = new Set<string>([
  'core.catalog.mcpServer.delete',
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
 * A failure before anything reached the daemon (at acquire, or a call that
 * was not forwarded). An unreachable daemon runs in process (true), or is the
 * outage where `refusesInProcess`. A service refusal (a hold, backoff or busy
 * budget, or a session the pool closed unforwarded) is the caller's own
 * answer (false), or the outage for a write under W5 recovery.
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
    operation === 'core.catalog.mcpServer.delete' &&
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
 * daemon. Account-managed servers and ANY configuration with a stored local
 * OAuth credential (even under `provider` or `authToken`) stay on Electron so
 * OAuth credentials never leave main and `tools-cache.json` fingerprints
 * always carry the matching `oauthRevision`.
 */
export function isMcpServerDaemonProbeEligible(input: {
  readonly type: 'command' | 'http';
  readonly handler: 'canopy' | 'provider' | 'account' | undefined;
  readonly hasConfig: boolean;
  readonly oauthRevision: string | undefined;
}): boolean {
  if (input.hasConfig && input.oauthRevision !== 'missing') return false;
  if (input.type === 'command') return true;
  if (input.handler === 'account') return false;
  return true;
}

interface RunOnDaemonOptions<T> {
  /**
   * Wraps ONLY the daemon RPC call (never `inProcess`) so daemon disk
   * mutations serialize with Electron's retained `configRepository` queues
   * without reentrancy deadlocks on fallback.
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
   * Returning a defined value reconciles an already-persisted mutation without
   * replaying `inProcess`.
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
      () => acquireSession(operation, grants),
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
      // No await between this check and the send.
      if (session.signal.aborted && !owner.signal.aborted)
        throw new McpSessionClosedBeforeSend();
      return call(session);
    };
    const value = options?.serializeDaemonCall
      ? await options.serializeDaemonCall(runCall)
      : await runCall();
    return { served: true, value };
  } catch (error) {
    if (error instanceof McpLocalStepError) throw error.failure;
    const { error: wrapped, unreachable: reason } = afterSend(session, error);
    // Nothing was sent: as at acquire, in process outside the disk turn,
    // never a lost reply.
    if (notForwarded(error)) {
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
      // An operation that needs the write grant (save, delete, and the
      // probes, which start servers and write tools-cache.json) may still be
      // running in the daemon after a post-send `daemon_unreachable` /
      // `connection_lost` failure, so it is never replayed in process: unless
      // `reconcileAfterSendFailure` confirms it, throw a retryable error so a
      // late daemon write cannot clobber a replayed save and a probe never
      // runs twice (CAN-9911).
      if (grants === WRITE_GRANTS) throw droppedBeforeConfirming(operation);
      return { served: false, reason: 'unreachable' };
    }
    const declined = declinedFallbackReason(wrapped);
    if (declined !== null) {
      noteFallback(operation, 'daemon_declined', declined);
      return { served: false, reason: DECLINED_REASONS[declined] };
    }
    // The daemon is reachable, so health is not noted; the write may have run.
    if (UNANSWERED_AS_UNCONFIRMED.has(operation) && unansweredWrite(wrapped)) {
      if (options?.windowCall) throw unconfirmedWrite();
      throw droppedBeforeConfirming(operation);
    }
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

/** Refuses an in-process write as the outage while W5 recovery holds. */
function admitInProcess(grants: readonly McpServerRouteGrant[]): void {
  if (heldForRecovery(grants)) throw outage();
}

/**
 * An in-process write's admission, checked again in its disk turn just
 * before its first publication. Writers pass it explicitly (CAN-10242).
 */
const admitInProcessWrite = (): void => admitInProcess(WRITE_GRANTS);

const READ_GRANTS = [CATALOG_GRANTS.read] as const;
const WRITE_GRANTS = [CATALOG_GRANTS.read, CATALOG_GRANTS.write] as const;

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
 * An in-process run receives `admitted`, to call in its disk turn right
 * before its first publication: under W5 recovery it refuses as the outage.
 */
export function saveMcpServerInDaemon(
  params: unknown,
  inProcess: (
    assignedId?: string,
    admitted?: () => void,
  ) => Promise<McpServerFileView>,
  options?: McpServerCallOptions & {
    readonly serializeDaemonCall?: (
      assignedId: string,
      fn: () => Promise<McpServerFileView>,
    ) => Promise<McpServerFileView>;
    readonly reconcileAfterSendFailure?: (
      assignedId: string,
    ) => Promise<McpServerFileView | undefined>;
  },
): Promise<{
  readonly value: McpServerFileView;
  readonly servedByDaemon: boolean;
}> {
  const parsed = CatalogMcpServerSaveParamsSchema.safeParse(params);
  if (!parsed.success) {
    // Before falling back, validate definition and configs against the daemon
    // read schema. A successful in-process save with fields that exceed the
    // daemon read schema (e.g. description > 16 384 chars) persists a record
    // the daemon cannot serve via get or index without a fallback for that error.
    const readCheck = McpServerDataViewSchema.safeParse({
      definition:
        typeof params === 'object' && params !== null && 'definition' in params
          ? params.definition
          : undefined,
      configs:
        typeof params === 'object' && params !== null && 'configs' in params
          ? params.configs
          : undefined,
    });
    if (!readCheck.success) {
      return Promise.reject(
        new Error(
          `MCP server save rejected: would create a record the daemon cannot serve (${readCheck.error.issues.map((i) => i.message).join('; ')})`,
        ),
      );
    }
    return inProcess().then((value) => ({ value, servedByDaemon: false }));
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
  return runOnDaemon<McpServerFileView>(
    'core.catalog.mcpServer.save',
    WRITE_GRANTS,
    DAEMON_MCP_SERVER_WRITE_PLATFORMS,
    async (session) => {
      const saved: CatalogMcpServerFileView = await session.instruction(
        'core.catalog.mcpServer.save',
        request,
      );
      return saved;
    },
    () => inProcess(assignedId, admitInProcessWrite),
    {
      windowCall: options?.windowCall === true,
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
}

function offersDeleteRevisionTwo(session: ElectronDaemonClient): boolean {
  return (
    (session.manifest.schemaRevisions?.get('core.catalog.mcpServer.delete') ??
      1) >= CORE_CATALOG_MCP_SERVER_DELETE_REVISION
  );
}

/**
 * The window's delete, which removes whatever is stored (no precondition).
 * Main clears the server's sign-ins after a confirmed delete (CAN-10242).
 * An in-process run calls `admitted` in its disk turn right before its first
 * publication (the unlink, or the index write when the definition is already
 * gone): under W5 recovery it refuses as the outage.
 */
export function deleteMcpServerInDaemon(
  serverId: string,
  inProcess: (admitted: () => void) => Promise<void>,
  options?: McpServerCallOptions & {
    readonly serializeDaemonCall?: (fn: () => Promise<void>) => Promise<void>;
    /**
     * Main's strict removal checks, run before the send (outside
     * `serializeDaemonCall`) when the daemon advertises only revision 1:
     * that older daemon's delete does not apply them.
     */
    readonly revisionOnePreflight?: () => Promise<void>;
  },
): Promise<{ readonly value: void; readonly servedByDaemon: boolean }> {
  const serializeDaemonCall = options?.serializeDaemonCall;
  const revisionOnePreflight = options?.revisionOnePreflight;
  return runOnDaemon<void>(
    'core.catalog.mcpServer.delete',
    WRITE_GRANTS,
    DAEMON_MCP_SERVER_WRITE_PLATFORMS,
    async (session) => {
      // Revision 2 without a precondition deletes as revision 1 does, but
      // only it answers `unlinkFailed`: the definition is still stored.
      await session.instruction(
        'core.catalog.mcpServer.delete',
        offersDeleteRevisionTwo(session)
          ? { serverId, revision: CORE_CATALOG_MCP_SERVER_DELETE_REVISION }
          : { serverId },
      );
    },
    () => inProcess(admitInProcessWrite),
    {
      windowCall: options?.windowCall === true,
      ...(serializeDaemonCall ? { serializeDaemonCall } : {}),
      ...(revisionOnePreflight
        ? {
            beforeTurn: async (session: ElectronDaemonClient) => {
              if (!offersDeleteRevisionTwo(session))
                await revisionOnePreflight();
            },
          }
        : {}),
    },
  );
}

/**
 * Turns one device config on or off in one locked daemon turn (CAN-10242).
 * The value is whether the config's state changed. An in-process run calls
 * `admitted` in its disk turn right before its first publication: under W5
 * recovery it refuses as the outage.
 */
export function setMcpConfigEnabledInDaemon(
  serverId: string,
  configId: string,
  enabled: boolean,
  inProcess: (admitted: () => void) => Promise<boolean>,
  options?: McpServerCallOptions & {
    readonly serializeDaemonCall?: (
      fn: () => Promise<boolean>,
    ) => Promise<boolean>;
    readonly beforeSend?: () => Promise<void>;
  },
): Promise<{ readonly value: boolean; readonly servedByDaemon: boolean }> {
  return runOnDaemon<boolean>(
    'core.catalog.mcpServer.config.setEnabled',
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
    () => inProcess(admitInProcessWrite),
    options,
  );
}

export function checkMcpServerHealthInDaemon(
  serverId: string,
  configId: string | undefined,
  inProcess: () => Promise<McpServerHealthCheckResult>,
  options?: McpServerCallOptions,
): Promise<{
  readonly value: McpServerHealthCheckResult;
  readonly servedByDaemon: boolean;
}> {
  return runOnDaemon<McpServerHealthCheckResult>(
    'core.catalog.mcpServer.health.check',
    WRITE_GRANTS,
    DAEMON_MCP_SERVER_PROBE_PLATFORMS,
    async (session) => {
      const result: CatalogMcpServerHealthCheckResult =
        await session.instruction('core.catalog.mcpServer.health.check', {
          serverId,
          ...(configId !== undefined ? { configId } : {}),
        });
      return {
        serverId: result.serverId,
        ...(result.configId !== undefined ? { configId: result.configId } : {}),
        status: result.status,
        ...(result.statusCode !== undefined
          ? { statusCode: result.statusCode }
          : {}),
        message: result.message,
        ...(result.responseTime !== undefined
          ? { responseTime: result.responseTime }
          : {}),
        checkedAt: result.checkedAt,
      };
    },
    inProcess,
    options,
  );
}

export function testMcpServerConnectionInDaemon(
  serverId: string,
  configId: string | undefined,
  inProcess: () => Promise<McpServerTestConnectionResult>,
  options?: McpServerCallOptions,
): Promise<{
  readonly value: McpServerTestConnectionResult;
  readonly servedByDaemon: boolean;
}> {
  return runOnDaemon<McpServerTestConnectionResult>(
    'core.catalog.mcpServer.connection.test',
    WRITE_GRANTS,
    DAEMON_MCP_SERVER_PROBE_PLATFORMS,
    async (session) => {
      const result: CatalogMcpServerTestConnectionResult =
        await session.instruction('core.catalog.mcpServer.connection.test', {
          serverId,
          ...(configId !== undefined ? { configId } : {}),
        });
      return {
        serverId: result.serverId,
        ...(result.configId !== undefined ? { configId: result.configId } : {}),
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
      };
    },
    inProcess,
    options,
  );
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
    reason === 'data_root' ||
    reason === 'declined_lease' ||
    reason === 'unreachable' ||
    reason === 'refused' ||
    reason === 'deadline'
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

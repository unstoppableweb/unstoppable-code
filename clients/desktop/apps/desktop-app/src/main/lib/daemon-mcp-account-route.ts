import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import {
  CanopyOperationError,
  canopyCancelledError,
  DAEMON_LEASE_REQUIRED_MESSAGE,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CATALOG_GRANTS,
  CORE_CATALOG_MCP_ACCOUNT_COPY_CODES,
  CORE_CATALOG_MCP_ACCOUNT_GET_SIGN_IN_REVISION,
  MCP_ACCOUNT_COPY_SUMMARY_REVISION,
  mcpAccountSignInError,
  type CanopyCallerDescriptor,
  type DaemonMcpAccountConnectParams,
  type DaemonMcpAccountConnectResult,
  type McpAccountCopyDeviceServerParams,
  type McpAccountCopyDeviceServerResult,
  type McpAccountListResult,
} from '@canopy/protocol/canopy-core';
import {
  ACCOUNT_MCP_TOOLS_REAUTH_REQUIRED,
  type AccountMcpConnection,
  type AccountMcpUpstreamTool,
} from '@canopy/protocol/mcp-servers';
import type { AccountMcpConnectionSummary } from '@canopy/execution-engine/types/mcp-servers';
import {
  daemonUnreachableReason,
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
import type { McpAccountHandoff } from '../mcp/copy-to-cloud';
import type { CloudAccountDaemonRoute } from '../canopy-cloud/daemon-account-provisioning';
import { peekCanopyCloudAccountId } from './canopy-cloud-account-store';
import { logMainProcessWarn } from './main-process-logging';
import { MCP_ACCOUNT_UNCERTAIN_WRITE } from '../ipc/app-error-rejection';
import { daemonUnavailableError } from './daemon-mcp-curated-route';
import { getDataDir, isSameDataRoot } from './paths';
import type { AccountMcpConnectionPoll } from '../canopy-cloud/mcp-account-poll-route';
import { awaitAccountMcpConnection } from '../canopy-cloud/mcp-connections';

/**
 * `core.catalog.mcpAccount.*` reads and writes on the daemon (CAN-3166 S12).
 *
 * Electron main is a thin client here: the MCP server IPC handlers call the
 * functions below, which send the op to core-daemon. A latched or unreachable
 * daemon, or a read's session lost after the send, refuses with a code-free
 * `unavailable` that IPC presents as the background service's outage; a
 * write's session lost after the send answers
 * `core.catalog.mcpAccount.daemonUnavailable` (CAN-9913 7.11ap). Live-session
 * ownership refusals run main's existing cloud call (`inProcess`): no account
 * to bind, another data root, an op the connection does not offer, a
 * definite admission refusal (signed out, or the daemon's reconciled custody
 * does not hold this sign-in), or a pre-effect decline. An unsettled
 * admission (no active lease, a reconciliation that failed or is still
 * pending past its budget) refuses as the outage with nothing sent, and
 * does not latch daemon health (CAN-9913 7.11ap R-D6). Main registers no
 * in-process `core.catalog.mcpAccount.*` handler.
 *
 * Reads (get, list, tools.listUpstream) and writes (remove, disconnect,
 * tools.set) are eligible on all three platforms after cloud custody
 * activation, account admission, and the connection's advertised capability
 * check, for local window senders only (a remote-bridge window runs in
 * process). A sign-in await polls `get` from main for every caller, Remote
 * Control included, bound to the account it started under (CAN-9913).
 * The integration connect operation and device copies always require the
 * daemon. Only the separate legacy start-account, update-account and MCP
 * reference rewriting IPC handlers keep their main paths.
 */

/** Platforms that route MCP account READ ops via the daemon. */
export const DAEMON_MCP_ACCOUNT_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/** Platforms that route MCP account WRITE ops via the daemon. */
export const DAEMON_MCP_ACCOUNT_WRITE_PLATFORMS: Readonly<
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

function selectDaemonMcpAccountRoute(
  platforms: Readonly<Record<PlatformOperatingSystem, boolean>>,
): boolean {
  const platform = hostPlatform();
  return (
    platform !== null &&
    platforms[platform] === true &&
    getDaemonDomainRoute(DAEMON_DOMAIN_IDS.cloudAccount) !== null
  );
}

/**
 * Whether main's account MCP list reads are routed to the daemon on this
 * host (CAN-10590): a send may still read it in process (another data root,
 * an op not offered, a refused admission).
 */
export function isDaemonMcpAccountReadRouteSelected(): boolean {
  return selectDaemonMcpAccountRoute(DAEMON_MCP_ACCOUNT_READ_PLATFORMS);
}

const owner = new AbortController();
const IN_PROCESS = Symbol();

/**
 * Main's own bound on one daemon call (CAN-9911 S12). The daemon gives each
 * cloud request 30 s and makes at most two (capability discovery, then the
 * op), so a reply later than this is not coming: the call is aborted, and a
 * write's result is unknown.
 */
export const DAEMON_MCP_ACCOUNT_CALL_DEADLINE_MS = 75_000;

// Least privilege per op kind: reads ask only for the read grant, writes only
// for the write grant (CAN-9911 S12).
const READ_GRANTS = [CATALOG_GRANTS.mcpAccountRead];
const WRITE_GRANTS = [CATALOG_GRANTS.mcpAccountWrite];

const routeUnavailable = new WeakSet<CanopyOperationError>();

/**
 * True for outage() and accountUnavailable() (nothing sent or done), never
 * for a write that may have completed (CAN-9913 S12-G).
 */
export function isMcpAccountRouteUnavailable(error: unknown): boolean {
  return error instanceof CanopyOperationError && routeUnavailable.has(error);
}

function accountUnavailable(): CanopyOperationError {
  const error = new CanopyOperationError({
    kind: 'invalid_argument',
    code: 'core.catalog.mcpAccount.accountUnavailable',
    message: 'Cloud account unavailable.',
    retry: { kind: 'never' },
  });
  routeUnavailable.add(error);
  return error;
}

/**
 * A write sent without a definite answer: it may have completed. Its message
 * is the fixed copy stable IPC shows for the code.
 */
function uncertainWriteError(): CanopyOperationError {
  const { code, copy } = MCP_ACCOUNT_UNCERTAIN_WRITE;
  return new CanopyOperationError({
    kind: 'unavailable',
    code,
    message: `${copy.title} ${copy.description}`,
    retry: { kind: 'never' },
  });
}

/**
 * A daemon outage with nothing changed (CAN-9913 7.11ap): code-free and
 * classified, so IPC presents the service's outage, never a defect.
 */
function outage(): CanopyOperationError {
  const error = classifyError(
    daemonUnavailableError('never'),
    'external.service_unavailable',
  );
  routeUnavailable.add(error);
  return error;
}

/**
 * `_meta` binding a daemon call to the account main is signed in as, and to
 * the absolute deadline main waits until: the daemon checks it immediately
 * before the cloud request, so a late call never starts a change.
 */
type AccountBinding = {
  readonly expectedCloudAccountId: string;
  readonly deadlineAt: string;
};

type Send<T> = (
  session: ElectronDaemonClient,
  _meta: AccountBinding,
  options: { readonly signal: AbortSignal },
) => Promise<T>;

/**
 * A sign-in await's poll (CAN-9913): the account the wait started under and
 * the absolute time (ms) the wait ends.
 */
interface AwaitBinding {
  readonly accountId: string;
  readonly deadlineAt: number;
}

async function askDaemon<T>(
  read: Send<T>,
  op: string,
  instruction: boolean,
  expectedCloudAccountId: string,
  isDefinite: (error: unknown) => boolean = isDefiniteWriteAnswer,
  bound?: AwaitBinding,
): Promise<T | typeof IN_PROCESS> {
  const accountRoute = getDaemonDomainRoute<CloudAccountDaemonRoute>(
    DAEMON_DOMAIN_IDS.cloudAccount,
  );
  if (!accountRoute) return IN_PROCESS;
  getElectronDaemonHealth().setConsumerEnabled('mcp_account_route', true);
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
    return IN_PROCESS;
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:mcp-account',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: instruction ? WRITE_GRANTS : READ_GRANTS,
  };
  let session: ElectronDaemonClient;
  try {
    session = (await getElectronDaemonConnections().get(caller, owner.signal))
      .client;
  } catch (error) {
    throw markUnreachable(error, 'connection_lost');
  }
  // An op this connection does not offer (an attached non-proven peer) runs
  // in process: nothing is sent, so admission need not settle first.
  if (!session.manifest.has('operations', op)) return IN_PROCESS;
  // A daemon without `get` revision 2 (pre-CAN-9913) never sends the
  // sign-in code, so an await's poll there is not offered either.
  if (
    bound &&
    (session.manifest.schemaRevisions?.get(op) ?? 1) <
      CORE_CATALOG_MCP_ACCOUNT_GET_SIGN_IN_REVISION
  )
    return IN_PROCESS;
  const dropped = (): boolean =>
    session.signal.aborted && !owner.signal.aborted;
  const accountIdentity = await accountRoute.admissionIdentity(session);
  if (accountIdentity === undefined) {
    // Nothing was sent. A definite refusal runs main's call; an unsettled
    // admission is the outage, without latching a reachable daemon's health.
    if (dropped()) throw markUnreachable(new Error(), 'connection_lost');
    if (accountRoute.admissionRefused(session)) return IN_PROCESS;
    throw outage();
  }
  // After a send, a changed admission means a write may have completed under
  // the old account: answer uncertain, never "nothing happened". A read whose
  // session ended or whose admission is now unsettled is the outage, not
  // another account.
  const assertAccountIdentity = async (): Promise<void> => {
    const now = await accountRoute.admissionIdentity(session);
    if (now === accountIdentity) return;
    if (instruction) throw uncertainWriteError();
    if (dropped()) throw markUnreachable(new Error(), 'connection_lost');
    throw now === undefined && !accountRoute.admissionRefused(session)
      ? outage()
      : accountUnavailable();
  };
  let answer: T;
  // Every call is bounded and aborts with the session (CAN-9911 S12). The
  // daemon gets the same absolute deadline, so its work ends with main's wait.
  // An await's poll ends with the wait when that is sooner (CAN-9913).
  const endsAt = Math.min(
    Date.now() + DAEMON_MCP_ACCOUNT_CALL_DEADLINE_MS,
    bound?.deadlineAt ?? Number.POSITIVE_INFINITY,
  );
  const deadlineAt = new Date(endsAt).toISOString();
  const signal = AbortSignal.any([
    session.signal,
    AbortSignal.timeout(Math.max(0, endsAt - Date.now())),
  ]);
  try {
    answer = await read(
      session,
      { expectedCloudAccountId, deadlineAt },
      { signal },
    );
  } catch (error) {
    if (dropped()) {
      // Neither is replayed in process: a read refuses unavailable, and a
      // write may already have reached the cloud.
      if (!instruction) throw markUnreachable(error, 'connection_lost');
      throw uncertainWriteError();
    }
    await assertAccountIdentity();
    // A write the daemon may have sent, without a definite answer (lost
    // reply, deadline, an internal error with no code), has an unknown
    // result: never reported as failed, never run again.
    if (instruction && !isDefinite(error)) throw uncertainWriteError();
    throw error;
  }
  await assertAccountIdentity();
  return answer;
}

function payloadOf(error: unknown): CanopyOperationError['payload'] | null {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : null;
}

/**
 * Daemon answers that settle a write either way: a refusal before any effect
 * or the cloud's own definite answer. Anything else after a send (no payload,
 * `internal`, `unavailable`, `deadline_exceeded`, `cancelled`, an unknown
 * outcome) leaves the result unknown. So does the control plane's in-flight
 * lease fence (code-free `not_found` "The client lease expired." or
 * `failed_precondition` "The client lease moved to another connection."),
 * which can answer after the handler was dispatched. Its pre-dispatch
 * refusal (`DAEMON_LEASE_REQUIRED_MESSAGE`) and domain answers settle it.
 */
const DEFINITE_WRITE_KINDS: ReadonlySet<string> = new Set([
  'invalid_argument',
  'not_found',
  'failed_precondition',
  'capability_unavailable',
  'permission_denied',
  'unauthenticated',
]);

function isDefiniteWriteAnswer(error: unknown): boolean {
  const payload = payloadOf(error);
  return (
    payload !== null &&
    DEFINITE_WRITE_KINDS.has(payload.kind) &&
    !/^The client lease /.test(payload.message)
  );
}

/**
 * The daemon refused before anything reached the cloud, so a write may run
 * in process: an explicit `accountMismatch` (main is signed in as another
 * account than the daemon's credential) or a lapsed lease. Every
 * `capability_unavailable` fails closed for a write, `hostUnattached` and
 * `notProvisioned` included: with cloud custody composed, the daemon is the
 * credential's one holder, so main never runs the write under its own
 * (CAN-9911 S12). A bare `capability_unavailable` or `not_found` may follow
 * a cloud call and is never replayed.
 */
function isPreEffectDecline(error: unknown): boolean {
  const payload = payloadOf(error);
  if (!payload) return false;
  const { kind, code, message } = payload;
  if (kind === 'capability_unavailable') return false;
  return (
    code === 'core.catalog.mcpAccount.accountMismatch' ||
    (code === undefined && message === DAEMON_LEASE_REQUIRED_MESSAGE)
  );
}

/** Reads also run in process on a decline: they have no effect. */
function readDeclined(error: unknown): boolean {
  const kind = payloadOf(error)?.kind;
  return kind === 'capability_unavailable' || kind === 'not_found';
}

async function runOnDaemon<T>(
  platforms: Readonly<Record<PlatformOperatingSystem, boolean>>,
  read: Send<T>,
  inProcess: () => Promise<T>,
  op: string,
  instructionMode = false,
  beforeSend?: () => void | Promise<void>,
  bound?: AwaitBinding,
): Promise<T> {
  if (!selectDaemonMcpAccountRoute(platforms)) return inProcess();
  // Bind the call to the account main is signed in as when the request
  // starts, before any setup await: the daemon refuses with accountMismatch
  // before any cloud call when its credential is another account's. With no
  // account to bind, nothing is sent (CAN-9911). An await binds its own.
  const expectedCloudAccountId = bound?.accountId ?? peekCanopyCloudAccountId();
  if (!expectedCloudAccountId) return inProcess();
  if (getElectronDaemonHealth().isLatched()) throw outage();
  // A fallback runs main's call under whoever is signed in now: after a
  // switch, the request's account is gone, so answer unavailable instead.
  const fallback = (): Promise<T> =>
    peekCanopyCloudAccountId() === expectedCloudAccountId
      ? inProcess()
      : Promise.reject(accountUnavailable());
  await beforeSend?.();
  let answer: T | typeof IN_PROCESS;
  try {
    answer = await askDaemon(
      read,
      op,
      instructionMode,
      expectedCloudAccountId,
      undefined,
      bound,
    );
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      // Only setup stages and dropped reads tag unreachable (see askDaemon).
      getElectronDaemonHealth().noteFallback('mcp_account_route', reason);
      throw outage();
    }
    // An await's poll never re-runs on main's credential after dispatch: a
    // lease fence or the daemon's unreadable custody is the outage, which
    // may be tried again; any other answer ends the wait as it is (CAN-9913).
    const payload = payloadOf(error);
    if (
      bound &&
      payload?.code === undefined &&
      (payload?.kind === 'unavailable' ||
        /^The client lease /.test(payload?.message ?? ''))
    ) {
      const retryable = classifyError(
        daemonUnavailableError('same_request'),
        'external.service_unavailable',
      );
      routeUnavailable.add(retryable);
      throw retryable;
    }
    if (
      isPreEffectDecline(error) ||
      (!instructionMode && !bound && readDeclined(error))
    ) {
      logMainProcessWarn('MCP account op in process (daemon declined)', {
        op,
      });
      return fallback();
    }
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
  return answer === IN_PROCESS ? fallback() : answer;
}

/**
 * Sender of a local (non-remote-bridge) window: the only caller the daemon
 * serves. `undefined` (main itself or a remote-bridge window) runs in process.
 */
type WindowSender = number | undefined;

function routeRead<T>(
  op: string,
  sender: WindowSender,
  send: Send<T>,
  inProcess: () => Promise<T>,
): Promise<T> {
  return sender === undefined
    ? inProcess()
    : runOnDaemon(DAEMON_MCP_ACCOUNT_READ_PLATFORMS, send, inProcess, op);
}

/**
 * A write runs in process only before anything was sent (unselected, op not
 * offered, admission definitely refused) or on an explicit
 * pre-effect `accountMismatch` / lapsed lease. Every `capability_unavailable`
 * and definite `not_found` is surfaced, never replayed. A dropped session, a
 * missed deadline, an in-flight lease fence or any answer without a definite
 * outcome is typed `unavailable` (`daemonUnavailable`): the change may have
 * completed.
 */
function routeWrite<T>(
  op: string,
  sender: WindowSender,
  send: Send<T>,
  inProcess: () => Promise<T>,
): Promise<T> {
  return sender === undefined
    ? inProcess()
    : runOnDaemon(
        DAEMON_MCP_ACCOUNT_WRITE_PLATFORMS,
        send,
        inProcess,
        op,
        true,
      );
}

/** Main's own callers (no window) on the daemon route (CAN-9913 S12-G). */
export function mainRouteRead<T>(
  op: string,
  send: Send<T>,
  inProcess: () => Promise<T>,
): Promise<T> {
  return runOnDaemon(DAEMON_MCP_ACCOUNT_READ_PLATFORMS, send, inProcess, op);
}

/** `beforeSend` runs right before each send; if it throws, nothing is sent. */
export function mainRouteWrite<T>(
  op: string,
  send: Send<T>,
  inProcess: () => Promise<T>,
  { beforeSend }: { beforeSend?: () => void | Promise<void> } = {},
): Promise<T> {
  const local = async (): Promise<T> => {
    await beforeSend?.();
    return inProcess();
  };
  const platforms = DAEMON_MCP_ACCOUNT_WRITE_PLATFORMS;
  return runOnDaemon(platforms, send, local, op, true, beforeSend);
}

/** The daemon's declared reauth outcome becomes main's plain-Error sentinel. */
function restoreReauthSentinel(error: unknown): never {
  if (
    error instanceof CanopyOperationError &&
    error.payload.code === 'core.catalog.mcpAccount.reauthRequired'
  )
    throw new Error(ACCOUNT_MCP_TOOLS_REAUTH_REQUIRED);
  throw error;
}

/** A daemon `get` row, which may carry a PENDING sign-in code (CAN-9913). */
type DaemonAccountRow = AccountMcpConnection & { lastError?: string | null };

/** Never handed past main: the in-process row has no `lastError` either. */
function withoutLastError(row: DaemonAccountRow): AccountMcpConnection {
  const connection = { ...row };
  delete connection.lastError;
  return connection;
}

/**
 * The one daemon `get` send. `revision` 2 (an await's poll) may answer a
 * PENDING row's sign-in code (CAN-9913); `wait` also aborts the query.
 */
function getAccountRowSend(
  id: string,
  revision?: typeof CORE_CATALOG_MCP_ACCOUNT_GET_SIGN_IN_REVISION,
  wait?: AbortSignal,
): Send<DaemonAccountRow> {
  return (session, _meta, call) => {
    const params = { id, ...(revision ? { revision } : {}), _meta };
    const options = wait
      ? { signal: AbortSignal.any([call.signal, wait]) }
      : call;
    return session.query('core.catalog.mcpAccount.get', params, options);
  };
}

export function getAccountMcpConnectionSend(
  id: string,
): Send<AccountMcpConnection> {
  return async (session, _meta, options) =>
    withoutLastError(await getAccountRowSend(id)(session, _meta, options));
}

/**
 * One `mcp-servers:await-account` poll on the daemon for every caller,
 * bound to the wait's own account and deadline (CAN-9913). An outage ends
 * the wait. The caller stops at `wait`'s abort even while session setup or
 * admission is pending; the shared session lives on, and nothing is sent
 * once `wait` aborted.
 */
export function pollAccountMcpConnectionOnRoute(
  id: string,
  bound: AwaitBinding,
  wait: AbortSignal,
  inProcess: () => Promise<AccountMcpConnectionPoll>,
): Promise<AccountMcpConnectionPoll> {
  const revision = CORE_CATALOG_MCP_ACCOUNT_GET_SIGN_IN_REVISION;
  const send: Send<AccountMcpConnectionPoll> = async (session, _meta, call) => {
    wait.throwIfAborted();
    const read = getAccountRowSend(id, revision, wait);
    const row = await read(session, _meta, call);
    const signInError = mcpAccountSignInError(row.status, row.lastError);
    return { connection: withoutLastError(row), signInError };
  };
  const polled = runOnDaemon(
    DAEMON_MCP_ACCOUNT_READ_PLATFORMS,
    send,
    inProcess,
    'core.catalog.mcpAccount.get',
    false,
    undefined,
    bound,
  );
  return new Promise<AccountMcpConnectionPoll>((resolve, reject): void => {
    const stop = (): void => {
      const reason: unknown = wait.reason;
      reject(reason instanceof Error ? reason : new Error('Wait ended.'));
    };
    if (wait.aborted) stop();
    else wait.addEventListener('abort', stop, { once: true });
    void polled
      .then(resolve, reject)
      .finally((): void => wait.removeEventListener('abort', stop));
  });
}

/** A cloud 5xx or lost reply on a poll (never a definite refusal or outage). */
export function isTransientAccountMcpPollFailure(error: unknown): boolean {
  const payload = payloadOf(error);
  return (
    (payload?.code === 'core.catalog.mcpAccount.connectionFailed' &&
      payload.retry.kind === 'same_request') ||
    (payload?.kind === 'internal' && payload.code === undefined)
  );
}

/**
 * `mcp-servers:await-account` on the daemon (CAN-9913): every poll of the
 * wait is `core.catalog.mcpAccount.get`, bound to the account the wait
 * started under. The await loop never imports this module, whose graph
 * reaches Electron, so the poll is handed to it here.
 */
export function awaitAccountMcpConnectionOnRoute(
  id: string,
  options?: { timeoutMs?: number },
): Promise<AccountMcpConnection> {
  return awaitAccountMcpConnection(id, options, {
    poll: pollAccountMcpConnectionOnRoute,
    isTransient: isTransientAccountMcpPollFailure,
  });
}

export function listAccountMcpConnectionsSend(): Send<
  AccountMcpConnectionSummary[]
> {
  return async (session, _meta, options) =>
    (await session.query('core.catalog.mcpAccount.list', { _meta }, options))
      .connections;
}

/**
 * Main's own list readers (CAN-9911 S2): full rows, scope claims and
 * `fetchedAt` from the daemon's 60 s per-account cache; `fresh` drops it.
 */
export function listFullAccountMcpConnectionsSend(
  fresh: boolean,
): Send<McpAccountListResult> {
  return (session, _meta, options) => {
    const params = { full: true, ...(fresh ? { fresh } : {}), _meta };
    return session.query('core.catalog.mcpAccount.list', params, options);
  };
}

export function listAccountMcpUpstreamToolsSend(
  id: string,
): Send<AccountMcpUpstreamTool[]> {
  return async (session, _meta, options) => {
    const listUpstream = 'core.catalog.mcpAccount.tools.listUpstream';
    return (await session.query(listUpstream, { id, _meta }, options)).tools;
  };
}

export function removeAccountMcpConnectionSend(
  id: string,
  options: { unlessConnected?: boolean },
): Send<{ removed: boolean }> {
  return (session, _meta, call) => {
    const params = { id, ...options, _meta };
    return session.instruction('core.catalog.mcpAccount.remove', params, call);
  };
}

export function disconnectAccountMcpConnectionSend(id: string): Send<void> {
  return async (session, _meta, options) => {
    const disconnect = 'core.catalog.mcpAccount.disconnect';
    await session.instruction(disconnect, { id, _meta }, options);
  };
}

// No editor fields or credential-bearing update may enter this route.
export function setAccountMcpEnabledInDaemon(
  id: string,
  enabled: boolean,
  validateCurrent?: () => Promise<void>,
): Promise<AccountMcpConnection> {
  const operation = 'core.catalog.mcpAccount.setEnabled';
  // The shared sender treats a throwing instruction as possibly sent. Keep
  // a pre-dispatch validation refusal distinct from an unknown PATCH outcome.
  let refusal: { error: unknown } | undefined;
  return runOnDaemon<AccountMcpConnection>(
    DAEMON_MCP_ACCOUNT_WRITE_PLATFORMS,
    async (session, _meta, options) => {
      try {
        await validateCurrent?.();
        if (peekCanopyCloudAccountId() !== _meta.expectedCloudAccountId)
          throw accountUnavailable();
      } catch (error) {
        refusal = { error };
        throw error;
      }
      return session.instruction(operation, { id, enabled, _meta }, options);
    },
    () => Promise.reject(outage()),
    operation,
    true,
  ).catch((error: unknown) => {
    throw refusal ? refusal.error : error;
  });
}

export function setAccountMcpConnectionToolsSend(
  id: string,
  tools: string[] | null,
): Send<AccountMcpConnection> {
  return (session, _meta, options) => {
    const setTools = 'core.catalog.mcpAccount.tools.set';
    return session.instruction(setTools, { id, tools, _meta }, options);
  };
}

export function getAccountMcpConnectionOnRoute(
  id: string,
  sender: WindowSender,
  inProcess: () => Promise<AccountMcpConnection>,
): Promise<AccountMcpConnection> {
  return routeRead(
    'core.catalog.mcpAccount.get',
    sender,
    getAccountMcpConnectionSend(id),
    inProcess,
  );
}

export function listAccountMcpConnectionsOnRoute(
  sender: WindowSender,
  inProcess: () => Promise<AccountMcpConnectionSummary[]>,
): Promise<AccountMcpConnectionSummary[]> {
  return routeRead(
    'core.catalog.mcpAccount.list',
    sender,
    listAccountMcpConnectionsSend(),
    inProcess,
  );
}

export function listAccountMcpUpstreamToolsOnRoute(
  id: string,
  sender: WindowSender,
  inProcess: () => Promise<AccountMcpUpstreamTool[]>,
): Promise<AccountMcpUpstreamTool[]> {
  return routeRead(
    'core.catalog.mcpAccount.tools.listUpstream',
    sender,
    listAccountMcpUpstreamToolsSend(id),
    inProcess,
  ).catch(restoreReauthSentinel);
}

export function removeAccountMcpConnectionOnRoute(
  id: string,
  options: { unlessConnected?: boolean },
  sender: WindowSender,
  inProcess: () => Promise<{ removed: boolean }>,
): Promise<{ removed: boolean }> {
  return routeWrite(
    'core.catalog.mcpAccount.remove',
    sender,
    removeAccountMcpConnectionSend(id, options),
    inProcess,
  );
}

export function disconnectAccountMcpConnectionOnRoute(
  id: string,
  sender: WindowSender,
  inProcess: () => Promise<void>,
): Promise<void> {
  return routeWrite(
    'core.catalog.mcpAccount.disconnect',
    sender,
    disconnectAccountMcpConnectionSend(id),
    inProcess,
  );
}

export function setAccountMcpConnectionToolsOnRoute(
  id: string,
  tools: string[] | null,
  sender: WindowSender,
  inProcess: () => Promise<AccountMcpConnection>,
): Promise<AccountMcpConnection> {
  return routeWrite(
    'core.catalog.mcpAccount.tools.set',
    sender,
    setAccountMcpConnectionToolsSend(id, tools),
    inProcess,
  );
}

const COPY_OPERATION = 'core.catalog.mcpAccount.copyDeviceServer';
const START_ANSWER_CODES: ReadonlySet<string> = new Set([
  ...CORE_CATALOG_MCP_ACCOUNT_COPY_CODES,
  'core.catalog.mcpAccount.invalidUrl',
  'core.catalog.mcpAccount.keyReused',
  'core.catalog.mcpAccount.outcomeUnknown',
]);

/** Preserve a typed daemon answer, including its explicit unknown outcome. */
function isKnownStartAnswer(error: unknown): boolean {
  const code = payloadOf(error)?.code;
  return (
    (code !== undefined && START_ANSWER_CODES.has(code)) ||
    isDefiniteWriteAnswer(error)
  );
}

// Both starts fail closed on every pre-send decline. No write can fall
// back to main, including when a session ends after the daemon received it.
async function startOnDaemon<T>(
  operation: string,
  expectedCloudAccountId: string,
  handoff: McpAccountHandoff,
  send: (
    session: ElectronDaemonClient,
    binding: AccountBinding,
    options: McpAccountHandoff,
  ) => Promise<T>,
): Promise<T> {
  const health = getElectronDaemonHealth();
  health.setConsumerEnabled('mcp_account_route', true);
  if (
    !selectDaemonMcpAccountRoute(DAEMON_MCP_ACCOUNT_WRITE_PLATFORMS) ||
    health.isLatched()
  )
    throw outage();
  let dispatched = false;
  let answer: T | typeof IN_PROCESS;
  try {
    answer = await askDaemon<T>(
      (session, binding, options) =>
        send(session, binding, {
          signal: AbortSignal.any([handoff.signal, options.signal]),
          // The client calls this only after admission and abort checks.
          markDispatched: () => {
            dispatched = true;
            handoff.markDispatched?.();
          },
        }),
      operation,
      true,
      expectedCloudAccountId,
      isKnownStartAnswer,
    );
  } catch (error) {
    if (!dispatched && handoff.signal.aborted) throw canopyCancelledError();
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      health.noteFallback('mcp_account_route', reason);
      throw outage();
    }
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload)
      : error;
  }
  if (answer === IN_PROCESS) throw outage();
  return answer;
}

export function copyDeviceMcpServerOnDaemon(
  params: Omit<McpAccountCopyDeviceServerParams, '_meta'>,
  expectedCloudAccountId: string,
  handoff: McpAccountHandoff,
): Promise<McpAccountCopyDeviceServerResult> {
  return startOnDaemon(
    COPY_OPERATION,
    expectedCloudAccountId,
    handoff,
    (session, _meta, options) => {
      const summary =
        (session.manifest.schemaRevisions?.get(COPY_OPERATION) ?? 1) >=
        MCP_ACCOUNT_COPY_SUMMARY_REVISION;
      return session.instruction(
        COPY_OPERATION,
        {
          ...params,
          _meta,
          ...(summary && { revision: MCP_ACCOUNT_COPY_SUMMARY_REVISION }),
        },
        options,
      );
    },
  );
}

const CONNECT_OPERATION = 'core.integration.mcpAccount.connect';

export function connectMcpAccountOnDaemon(
  params: DaemonMcpAccountConnectParams,
  expectedCloudAccountId: string,
  handoff: McpAccountHandoff,
): Promise<DaemonMcpAccountConnectResult> {
  return startOnDaemon(
    CONNECT_OPERATION,
    expectedCloudAccountId,
    handoff,
    (session, binding, options) => {
      const deadlineAt = params._meta.deadlineAt;
      const _meta = {
        ...binding,
        idempotencyKey: params._meta.idempotencyKey,
        ...(deadlineAt &&
        Date.parse(deadlineAt) < Date.parse(binding.deadlineAt)
          ? { deadlineAt }
          : {}),
      };
      return session.instruction(
        CONNECT_OPERATION,
        { ...params, _meta },
        options,
      );
    },
  );
}

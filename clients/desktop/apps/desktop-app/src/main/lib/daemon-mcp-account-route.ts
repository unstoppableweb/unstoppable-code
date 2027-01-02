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
  type McpAccountReauthReport,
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

export const DAEMON_MCP_ACCOUNT_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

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

export function isDaemonMcpAccountReadRouteSelected(): boolean {
  return selectDaemonMcpAccountRoute(DAEMON_MCP_ACCOUNT_READ_PLATFORMS);
}

const owner = new AbortController();
const IN_PROCESS = Symbol();

export const DAEMON_MCP_ACCOUNT_CALL_DEADLINE_MS = 75_000;

const READ_GRANTS = [CATALOG_GRANTS.mcpAccountRead];
const WRITE_GRANTS = [CATALOG_GRANTS.mcpAccountWrite];

const routeUnavailable = new WeakSet<CanopyOperationError>();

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

function uncertainWriteError(): CanopyOperationError {
  const { code, copy } = MCP_ACCOUNT_UNCERTAIN_WRITE;
  return new CanopyOperationError({
    kind: 'unavailable',
    code,
    message: `${copy.title} ${copy.description}`,
    retry: { kind: 'never' },
  });
}

function outage(): CanopyOperationError {
  const error = classifyError(
    daemonUnavailableError('never'),
    'external.service_unavailable',
  );
  routeUnavailable.add(error);
  return error;
}

type AccountBinding = {
  readonly expectedCloudAccountId: string;
  readonly deadlineAt: string;
};

type Send<T> = (
  session: ElectronDaemonClient,
  _meta: AccountBinding,
  options: { readonly signal: AbortSignal },
) => Promise<T>;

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
  if (!session.manifest.has('operations', op)) return IN_PROCESS;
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
    if (dropped()) throw markUnreachable(new Error(), 'connection_lost');
    if (accountRoute.admissionRefused(session)) return IN_PROCESS;
    throw outage();
  }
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
      if (!instruction) throw markUnreachable(error, 'connection_lost');
      throw uncertainWriteError();
    }
    await assertAccountIdentity();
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
  const expectedCloudAccountId = bound?.accountId ?? peekCanopyCloudAccountId();
  if (!expectedCloudAccountId) return inProcess();
  if (getElectronDaemonHealth().isLatched()) throw outage();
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
      getElectronDaemonHealth().noteFallback('mcp_account_route', reason);
      throw outage();
    }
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

export function mainRouteRead<T>(
  op: string,
  send: Send<T>,
  inProcess: () => Promise<T>,
): Promise<T> {
  return runOnDaemon(DAEMON_MCP_ACCOUNT_READ_PLATFORMS, send, inProcess, op);
}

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

export function reportAccountMcpReauthInDaemon(
  build: (
    session: ElectronDaemonClient,
    accountId: string,
  ) => McpAccountReauthReport,
): Promise<ElectronDaemonClient | null> {
  return mainRouteWrite<ElectronDaemonClient | null>(
    'core.catalog.mcpAccount.reauth.report',
    async (session, _meta, options) => {
      await session.instruction(
        'core.catalog.mcpAccount.reauth.report',
        { ...build(session, _meta.expectedCloudAccountId), _meta },
        options,
      );
      return session;
    },
    () => Promise.resolve(null),
  );
}

function restoreReauthSentinel(error: unknown): never {
  if (
    error instanceof CanopyOperationError &&
    error.payload.code === 'core.catalog.mcpAccount.reauthRequired'
  )
    throw new Error(ACCOUNT_MCP_TOOLS_REAUTH_REQUIRED);
  throw error;
}

type DaemonAccountRow = AccountMcpConnection & { lastError?: string | null };

function withoutLastError(row: DaemonAccountRow): AccountMcpConnection {
  const connection = { ...row };
  delete connection.lastError;
  return connection;
}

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

export function isTransientAccountMcpPollFailure(error: unknown): boolean {
  const payload = payloadOf(error);
  return (
    (payload?.code === 'core.catalog.mcpAccount.connectionFailed' &&
      payload.retry.kind === 'same_request') ||
    (payload?.kind === 'internal' && payload.code === undefined)
  );
}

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

export function setAccountMcpEnabledInDaemon(
  id: string,
  enabled: boolean,
  validateCurrent?: () => Promise<void>,
): Promise<AccountMcpConnection> {
  const operation = 'core.catalog.mcpAccount.setEnabled';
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

function isKnownStartAnswer(error: unknown): boolean {
  const code = payloadOf(error)?.code;
  return (
    (code !== undefined && START_ANSWER_CODES.has(code)) ||
    isDefiniteWriteAnswer(error)
  );
}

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

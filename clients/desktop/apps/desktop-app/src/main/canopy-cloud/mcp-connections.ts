import { AccountMcpConnectionError } from '@canopy/execution-engine/types/mcp-servers';
import {
  McpScopeAccountsListSchema,
  type McpScopeClaim,
} from '@canopy/protocol/canopy-core';
import { forgetAccountMcpServerAccounts } from '../mcp/account-mcp-server-accounts';
import {
  ACCOUNT_MCP_CONNECTION_EDIT_CAPABILITY,
  ACCOUNT_MCP_TOOLS_REAUTH_REQUIRED,
  isAccountMcpSignInPath,
} from '@canopy/protocol/mcp-servers';
import {
  startAccountInDaemon,
  updateAccountInDaemon,
} from '../lib/daemon-mcp-management-route';
import { accountMcpConnectionUnusableReason } from './mcp-connection-usable';
import { createHash } from 'node:crypto';
import {
  assertCanopyCloudCapability,
  CanopyCloudClientError,
  requestCanopyCloudJson,
  resolveCanopyCloudCredentialContext,
  type CanopyCloudCredentialContext,
  type CanopyCloudJsonRequestInit,
} from './client';

import type {
  AccountMcpConnection,
  AccountMcpUpstreamTool,
  StartAccountMcpConnectionRequest,
  StartAccountMcpConnectionResponse,
  UpdateAccountMcpConnectionRequest,
} from '@canopy/execution-engine/types/mcp-servers';
export type { AccountMcpConnection } from '@canopy/execution-engine/types/mcp-servers';
import { openExternalUrl } from '../mcp/oauth-client';
import type {
  AccountMcpConnectionPoll,
  AccountMcpPollRoute,
} from './mcp-account-poll-route';
import {
  peekCanopyCloudAccountId,
  subscribeCanopyCloudAccountChanges,
} from '../lib/canopy-cloud-account-store';
import {
  matchAccountMcpConnection,
  type AccountMcpConnectionMatchTarget,
} from '@canopy/desktop-shared/lib/effective-plugin-selections';

export type AccountMcpConnectionTarget = AccountMcpConnectionMatchTarget;

let generation = 0;
let cache:
  | { owner: string; expiresAt: number; rows: AccountMcpConnection[] }
  | undefined;
const pending = new Map<string, Promise<AccountMcpConnection[]>>();

export function accountMcpConnectionsGeneration(): number {
  return generation;
}

export async function acceptDaemonAccountMcpList(
  listed: {
    readonly connections: AccountMcpConnection[];
    readonly scopeAccounts?: unknown;
    readonly fetchedAt?: number;
  },
  startedGeneration: number,
  accountId: string,
): Promise<void> {
  if (listed.fetchedAt === undefined) return;
  const credentials = await resolveCanopyCloudCredentialContext();
  if (
    !credentials.apiKey ||
    credentials.account?.id !== accountId ||
    generation !== startedGeneration
  )
    return;
  const owner = credentialOwner(credentials);
  const expiresAt = listed.fetchedAt + 60_000;
  if (
    expiresAt <= Date.now() ||
    (cache?.owner === owner && cache.expiresAt >= expiresAt)
  )
    return;
  const rows = listed.connections.map(projectConnection);
  cache = { owner, rows, expiresAt };
  scopeAccountsListener?.(
    mcpScopeAccountsSnapshot(
      { scopeAccounts: listed.scopeAccounts },
      credentials,
      rows,
    ),
  );
}

export function invalidateAccountMcpConnections(): void {
  generation += 1;
  cache = undefined;
  pending.clear();
}

export function accountMcpConnectionsChanged(): void {
  invalidateAccountMcpConnections();
  forgetAccountMcpServerAccounts();
}

const CONNECTIONS_PATH = '/api/v1/mcp-connections';

export function credentialOwner(
  credentials: Pick<CanopyCloudCredentialContext, 'baseUrl' | 'apiKey'>,
): string {
  return createHash('sha256')
    .update(JSON.stringify([credentials.baseUrl, credentials.apiKey]))
    .digest('hex');
}

export interface McpScopeAccountsSnapshot {
  readonly owner: string;
  readonly accountId: string;
  readonly claims: readonly McpScopeClaim[];
  readonly storedClaims: readonly (McpScopeClaim & {
    readonly usable: boolean;
  })[];
  readonly connectionIds: readonly string[];
}

let scopeAccountsListener:
  | ((snapshot: McpScopeAccountsSnapshot | null) => unknown)
  | undefined;

export function subscribeMcpScopeAccounts(
  listener: (snapshot: McpScopeAccountsSnapshot | null) => unknown,
): void {
  scopeAccountsListener = listener;
}

export function mcpScopeAccountsSnapshot(
  payload: unknown,
  credentials: CanopyCloudCredentialContext,
  rows: readonly { readonly id: string }[],
): McpScopeAccountsSnapshot | null {
  const listed =
    typeof payload === 'object' &&
    payload !== null &&
    'scopeAccounts' in payload
      ? McpScopeAccountsListSchema.safeParse(payload.scopeAccounts)
      : undefined;
  if (!listed?.success || listed.data.accountId !== credentials.account?.id)
    return null;
  return {
    owner: credentialOwner(credentials),
    accountId: listed.data.accountId,
    claims: listed.data.claims,
    storedClaims:
      listed.data.storedClaims ??
      listed.data.claims.map((claim) => ({ ...claim, usable: true })),
    connectionIds: rows.map(({ id }) => id),
  };
}

async function connectionRequest(
  path: string,
  init: CanopyCloudJsonRequestInit = {},
  boundCredentials?: CanopyCloudCredentialContext,
  editing = false,
  validateCurrent?: () => Promise<void>,
  afterRequest?: () => Promise<void>,
): Promise<unknown> {
  const credentials =
    boundCredentials ?? (await resolveCanopyCloudCredentialContext());
  if (!credentials.apiKey)
    throw new CanopyCloudClientError(
      'missing-api-key',
      'Sign in to use account MCP connections.',
    );
  await assertCanopyCloudCapability(
    'mcp-connections-v1',
    credentials,
    init.signal ?? undefined,
  );
  if (editing)
    await assertCanopyCloudCapability(
      ACCOUNT_MCP_CONNECTION_EDIT_CAPABILITY,
      credentials,
      init.signal ?? undefined,
    );
  const payload = await requestCanopyCloudJson<unknown>(
    `${CONNECTIONS_PATH}${path}`,
    {
      ...init,
      credentialContext: credentials,
      beforeRequest: validateCurrent,
    },
  );
  if (afterRequest) {
    await afterRequest();
    return payload;
  }
  const current = await resolveCanopyCloudCredentialContext();
  if (
    current.apiKey !== credentials.apiKey ||
    current.baseUrl !== credentials.baseUrl
  )
    throw new AccountMcpConnectionError('account-changed');
  return payload;
}

function readConnection(payload: unknown): AccountMcpConnection {
  if (
    !payload ||
    typeof payload !== 'object' ||
    !('connection' in payload) ||
    !isConnection(payload.connection)
  )
    throw new CanopyCloudClientError(
      'invalid-response',
      'Invalid account MCP connection response.',
    );
  return projectConnection(payload.connection);
}

function projectConnection(row: AccountMcpConnection): AccountMcpConnection {
  return {
    id: row.id,
    serverKey: row.serverKey,
    configId: row.configId,
    displayName: row.displayName,
    status: row.status,
    routeId: row.routeId,
    enabledTools: row.enabledTools,
    kind: row.kind,
    ...(row.authMode ? { authMode: row.authMode } : {}),
    ...(typeof row.upstreamHost === 'string' && row.upstreamHost
      ? { upstreamHost: row.upstreamHost }
      : {}),
    ...(typeof row.hasExtraHeaders === 'boolean'
      ? { hasExtraHeaders: row.hasExtraHeaders }
      : {}),
    ...(typeof row.enabled === 'boolean' ? { enabled: row.enabled } : {}),
    ...(typeof row.label === 'string' && row.label ? { label: row.label } : {}),
    ...(typeof row.isDefault === 'boolean' ? { isDefault: row.isDefault } : {}),
  };
}

export async function startAccountMcpConnection(
  request: StartAccountMcpConnectionRequest,
): Promise<StartAccountMcpConnectionResponse> {
  const { expectedAccountId, browser, ...body } = request;
  const credentials = await resolveCanopyCloudCredentialContext();
  if (
    expectedAccountId !== undefined &&
    credentials.account?.id !== expectedAccountId
  )
    throw new AccountMcpConnectionError('account-changed');
  if (!credentials.account?.id)
    throw new AccountMcpConnectionError('account-changed');
  const payload = await startAccountInDaemon(
    body,
    credentials.account.id,
  ).finally(accountMcpConnectionsChanged);
  const active = await resolveCanopyCloudCredentialContext();
  if (
    active.apiKey !== credentials.apiKey ||
    active.baseUrl !== credentials.baseUrl ||
    active.account?.id !== credentials.account.id
  )
    throw new AccountMcpConnectionError('account-changed');
  if (
    payload &&
    typeof payload === 'object' &&
    'authorizationUrl' in payload &&
    typeof payload.authorizationUrl === 'string'
  ) {
    const url = new URL(payload.authorizationUrl);
    if (url.protocol !== 'https:' || url.username || url.password)
      throw new CanopyCloudClientError(
        'invalid-response',
        'Invalid account authorization URL.',
      );
    const signInPath =
      'signInPath' in payload && isAccountMcpSignInPath(payload.signInPath)
        ? payload.signInPath
        : null;
    if (browser === 'embedded') {
      let embeddedUrl: string | null = null;
      if (signInPath !== null) {
        const { mintAuthenticatedCloudPageUrl } =
          await import('./authenticated-cloud-page');
        embeddedUrl = await mintAuthenticatedCloudPageUrl(
          signInPath,
          credentials,
        );
        if (embeddedUrl === null) {
          try {
            const base = new URL(credentials.baseUrl);
            const page = new URL(signInPath, base);
            if (
              (page.protocol === 'https:' || page.protocol === 'http:') &&
              !page.username &&
              !page.password &&
              page.origin === base.origin
            )
              embeddedUrl = page.toString();
          } catch {}
        }
      }
      const current = await resolveCanopyCloudCredentialContext();
      if (
        current.apiKey !== credentials.apiKey ||
        current.baseUrl !== credentials.baseUrl ||
        current.account?.id !== credentials.account?.id
      )
        throw new AccountMcpConnectionError('account-changed');
      return {
        authorizationUrl: url.toString(),
        embeddedUrl: embeddedUrl ?? url.toString(),
      };
    }
    await openAccountMcpSignIn(url.toString(), signInPath, credentials);
    return { authorizationUrl: url.toString() };
  }
  return { connection: readConnection(payload) };
}

export async function openAccountMcpSignIn(
  authorizationUrl: string,
  signInPath: string | null,
  credentials: CanopyCloudCredentialContext | null,
): Promise<void> {
  let opened = false;
  if (signInPath !== null && credentials !== null) {
    const { openAuthenticatedCloudPage } =
      await import('./authenticated-cloud-page');
    opened = await openAuthenticatedCloudPage(signInPath, {
      credentialContext: credentials,
    });
  }
  if (!opened) await openExternalUrl(authorizationUrl);
}

export async function getAccountMcpConnection(
  id: string,
): Promise<AccountMcpConnection> {
  return readConnection(await connectionRequest(`/${encodeURIComponent(id)}`));
}

const SIGN_IN_ERROR_CODE = /^[a-z0-9_-]{1,64}$/i;

function pendingSignInError(payload: unknown): string | null {
  if (
    !payload ||
    typeof payload !== 'object' ||
    !('connection' in payload) ||
    !payload.connection ||
    typeof payload.connection !== 'object' ||
    !('status' in payload.connection) ||
    payload.connection.status !== 'PENDING' ||
    !('lastError' in payload.connection)
  )
    return null;
  const code = payload.connection.lastError;
  return typeof code === 'string' && SIGN_IN_ERROR_CODE.test(code)
    ? code
    : null;
}

function pause(signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve): void => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, 3_000);
    signal.addEventListener('abort', done, { once: true });
  });
}

export async function disconnectAccountMcpConnection(
  id: string,
): Promise<void> {
  await connectionRequest(`/${encodeURIComponent(id)}`, { method: 'DELETE' });
  accountMcpConnectionsChanged();
}

export async function setAccountMcpConnectionTools(
  id: string,
  tools: string[] | null,
): Promise<AccountMcpConnection> {
  const connection = readConnection(
    await connectionRequest(`/${encodeURIComponent(id)}/tools`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabledTools: tools }),
    }),
  );
  invalidateAccountMcpConnections();
  return connection;
}

export async function accountMcpConnectionsEditable(): Promise<boolean> {
  try {
    const credentials = await resolveCanopyCloudCredentialContext();
    if (!credentials.apiKey) return false;
    await assertCanopyCloudCapability(
      ACCOUNT_MCP_CONNECTION_EDIT_CAPABILITY,
      credentials,
    );
    return true;
  } catch {
    return false;
  }
}

export async function updateAccountMcpConnection(
  id: string,
  request: UpdateAccountMcpConnectionRequest,
  validateCurrent?: () => Promise<void>,
): Promise<AccountMcpConnection> {
  if (
    typeof request.enabled === 'boolean' &&
    Object.keys(request).length === 1
  ) {
    const { setAccountMcpEnabledInDaemon } =
      await import('../lib/daemon-mcp-account-route');
    try {
      return await setAccountMcpEnabledInDaemon(
        id,
        request.enabled,
        validateCurrent,
      );
    } finally {
      accountMcpConnectionsChanged();
    }
  }
  const { expectedAccountId, ...body } = request;
  const credentials = await resolveCanopyCloudCredentialContext();
  if (
    expectedAccountId !== undefined &&
    credentials.account?.id !== expectedAccountId
  )
    throw new AccountMcpConnectionError('account-changed');
  if (!credentials.account?.id)
    throw new AccountMcpConnectionError('account-changed');
  const payload = await updateAccountInDaemon(
    id,
    body,
    credentials.account.id,
    validateCurrent,
  ).finally(accountMcpConnectionsChanged);
  return readConnection(payload);
}

export async function removeAccountMcpConnection(
  id: string,
  { unlessConnected = false }: { unlessConnected?: boolean } = {},
  validateCurrent?: () => Promise<void>,
): Promise<{ removed: boolean }> {
  if (unlessConnected) return abandonAccountMcpConnection(id, validateCurrent);
  const editable = await accountMcpConnectionsEditable();
  try {
    await connectionRequest(
      `/${encodeURIComponent(id)}${editable ? '?remove=1' : ''}`,
      { method: 'DELETE' },
      undefined,
      false,
      validateCurrent,
    );
  } catch (error) {
    if (
      error instanceof CanopyCloudClientError &&
      error.status === 404 &&
      error.serverCode === 'not_found'
    )
      return { removed: true };
    throw error;
  } finally {
    accountMcpConnectionsChanged();
  }
  return { removed: editable };
}

async function abandonAccountMcpConnection(
  id: string,
  validateCurrent?: () => Promise<void>,
): Promise<{ removed: boolean }> {
  try {
    await connectionRequest(
      `/${encodeURIComponent(id)}/abandon`,
      { method: 'POST' },
      undefined,
      false,
      validateCurrent,
    );
    return { removed: true };
  } catch (error) {
    if (error instanceof CanopyCloudClientError) {
      if (error.status === 404 && error.serverCode === 'not_found')
        return { removed: true };
      if (error.serverCode === 'connection_connected' || error.status === 404)
        return { removed: false };
    }
    throw error;
  } finally {
    accountMcpConnectionsChanged();
  }
}

function readUpstreamTool(value: unknown): AccountMcpUpstreamTool | null {
  if (
    !value ||
    typeof value !== 'object' ||
    !('name' in value) ||
    typeof value.name !== 'string' ||
    !value.name
  )
    return null;
  return {
    name: value.name,
    ...('title' in value && typeof value.title === 'string'
      ? { title: value.title }
      : {}),
    ...('description' in value && typeof value.description === 'string'
      ? { description: value.description }
      : {}),
  };
}

export async function listAccountMcpUpstreamTools(
  id: string,
): Promise<AccountMcpUpstreamTool[]> {
  let payload: unknown;
  try {
    payload = await connectionRequest(`/${encodeURIComponent(id)}/tools`);
  } catch (error) {
    if (
      error instanceof CanopyCloudClientError &&
      error.serverCode === ACCOUNT_MCP_TOOLS_REAUTH_REQUIRED
    )
      throw new Error(ACCOUNT_MCP_TOOLS_REAUTH_REQUIRED);
    throw error;
  }
  if (
    !payload ||
    typeof payload !== 'object' ||
    !('tools' in payload) ||
    !Array.isArray(payload.tools)
  )
    throw new CanopyCloudClientError(
      'invalid-response',
      'Invalid account MCP tools response.',
    );
  return payload.tools
    .map(readUpstreamTool)
    .filter((tool): tool is AccountMcpUpstreamTool => tool !== null);
}

export async function awaitAccountMcpConnection(
  id: string,
  { timeoutMs = 10 * 60_000 }: { timeoutMs?: number } = {},
  route: AccountMcpPollRoute,
): Promise<AccountMcpConnection> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
    throw new Error('Invalid connection timeout.');
  const controller = new AbortController();
  const deadlineAt = Date.now() + timeoutMs;
  const timeout = setTimeout((): void => controller.abort(), timeoutMs);
  let unsubscribe = (): void => undefined;
  try {
    const bounded = <T>(work: Promise<T>): Promise<T> =>
      new Promise<T>((resolve, reject): void => {
        const stop = (): void => {
          const reason: unknown = controller.signal.reason;
          reject(reason instanceof Error ? reason : new Error('Wait ended.'));
        };
        if (controller.signal.aborted) stop();
        else controller.signal.addEventListener('abort', stop, { once: true });
        void work
          .then(resolve, reject)
          .finally((): void =>
            controller.signal.removeEventListener('abort', stop),
          );
      });
    type Entry = Parameters<
      Parameters<typeof subscribeCanopyCloudAccountChanges>[0]
    >[0];
    let fenceOwner: CanopyCloudCredentialContext | null = null;
    const started = peekCanopyCloudAccountId();
    const seen: { unvouched: boolean; last?: { entry: Entry } } = {
      unvouched: false,
    };
    const fence = (entry: Entry): void => {
      if (
        fenceOwner !== null &&
        (entry === null ||
          entry.apiKey !== fenceOwner.apiKey ||
          entry.account?.id !== fenceOwner.account?.id)
      )
        controller.abort(new AccountMcpConnectionError('account-changed'));
    };
    unsubscribe = subscribeCanopyCloudAccountChanges((entry): void => {
      if (fenceOwner !== null) {
        fence(entry);
        return;
      }
      seen.last = { entry };
      if (!started || entry?.account?.id !== started) seen.unvouched = true;
    });
    const strict = { preserveAccountReadErrors: true };
    const owner = await bounded(resolveCanopyCloudCredentialContext(strict));
    fenceOwner = owner;
    if (
      seen.unvouched ||
      (typeof started === 'string' && owner.account?.id !== started)
    )
      controller.abort(new AccountMcpConnectionError('account-changed'));
    if (seen.last) fence(seen.last.entry);
    const fenced = (): void => {
      const reason: unknown = controller.signal.reason;
      if (reason instanceof AccountMcpConnectionError) throw reason;
    };
    fenced();
    const assertOwner = async (): Promise<void> => {
      fenced();
      const current = await bounded(
        resolveCanopyCloudCredentialContext(strict),
      ).catch((error: unknown) => {
        const signedOut =
          error instanceof CanopyCloudClientError &&
          error.code === 'missing-api-key';
        if (signedOut) return null;
        throw error;
      });
      if (
        current === null ||
        current.apiKey !== owner.apiKey ||
        current.baseUrl !== owner.baseUrl ||
        current.account?.id !== owner.account?.id
      )
        throw new AccountMcpConnectionError('account-changed');
    };
    const beforeAttempt = async (): Promise<void> => {
      await assertOwner();
      controller.signal.throwIfAborted();
      if (Date.now() >= deadlineAt)
        throw new AccountMcpConnectionError('connection-timeout');
    };
    const accountId = owner.account?.id;
    if (!accountId) throw new AccountMcpConnectionError('account-changed');
    let transientFailures = 0;
    for (;;) {
      controller.signal.throwIfAborted();
      await assertOwner();
      const inProcess = async (): Promise<AccountMcpConnectionPoll> => {
        controller.signal.throwIfAborted();
        if (Date.now() >= deadlineAt) throw new Error('Wait ended.');
        const payload = await connectionRequest(
          `/${encodeURIComponent(id)}`,
          { signal: controller.signal },
          owner,
          false,
          beforeAttempt,
          assertOwner,
        );
        const signInError = pendingSignInError(payload);
        return { connection: readConnection(payload), signInError };
      };
      let poll: AccountMcpConnectionPoll | null = null;
      try {
        controller.signal.throwIfAborted();
        poll = await route.poll(
          id,
          { accountId, deadlineAt },
          controller.signal,
          inProcess,
        );
        transientFailures = 0;
      } catch (error) {
        fenced();
        if (controller.signal.aborted || Date.now() >= deadlineAt) throw error;
        await assertOwner();
        transientFailures += 1;
        if (!route.isTransient(error) || transientFailures > 2) throw error;
      }
      await assertOwner();
      if (poll === null) {
        await pause(controller.signal);
        continue;
      }
      const { connection, signInError } = poll;
      controller.signal.throwIfAborted();
      fenced();
      if (Date.now() >= deadlineAt)
        throw new AccountMcpConnectionError('connection-timeout');
      if (signInError !== null)
        throw new AccountMcpConnectionError('connect-refused', undefined, {
          serverCode: signInError,
        });
      if (connection.status !== 'PENDING') {
        accountMcpConnectionsChanged();
        return connection;
      }
      await pause(controller.signal);
    }
  } catch (error) {
    if (error instanceof AccountMcpConnectionError) throw error;
    if (controller.signal.aborted || Date.now() >= deadlineAt)
      throw new AccountMcpConnectionError('connection-timeout');
    throw error;
  } finally {
    clearTimeout(timeout);
    unsubscribe();
  }
}

function isConnection(value: unknown): value is AccountMcpConnection {
  if (typeof value !== 'object' || value === null) return false;
  return (
    'id' in value &&
    typeof value.id === 'string' &&
    'serverKey' in value &&
    typeof value.serverKey === 'string' &&
    'configId' in value &&
    typeof value.configId === 'string' &&
    'displayName' in value &&
    typeof value.displayName === 'string' &&
    'routeId' in value &&
    typeof value.routeId === 'string' &&
    /^[a-zA-Z0-9_-]+$/.test(value.routeId) &&
    'status' in value &&
    ['PENDING', 'CONNECTED', 'REAUTH_REQUIRED', 'DISCONNECTED'].includes(
      String(value.status),
    ) &&
    'kind' in value &&
    (value.kind === 'CURATED' || value.kind === 'CUSTOM') &&
    (!('authMode' in value) ||
      value.authMode === undefined ||
      value.authMode === 'OAUTH' ||
      value.authMode === 'BEARER' ||
      value.authMode === 'NONE') &&
    (!('upstreamHost' in value) ||
      value.upstreamHost === undefined ||
      typeof value.upstreamHost === 'string') &&
    (!('hasExtraHeaders' in value) ||
      value.hasExtraHeaders === undefined ||
      typeof value.hasExtraHeaders === 'boolean') &&
    (!('enabled' in value) ||
      value.enabled === undefined ||
      typeof value.enabled === 'boolean') &&
    'enabledTools' in value &&
    (value.enabledTools === null ||
      (Array.isArray(value.enabledTools) &&
        value.enabledTools.every(
          (tool: unknown): boolean => typeof tool === 'string',
        )))
  );
}

export async function listAccountMcpConnections(
  options: { preserveAccountReadErrors?: boolean } = {},
): Promise<AccountMcpConnection[]> {
  const strict = options.preserveAccountReadErrors === true;
  const resolveCredentials = (): ReturnType<
    typeof resolveCanopyCloudCredentialContext
  > =>
    strict
      ? resolveCanopyCloudCredentialContext({ preserveAccountReadErrors: true })
      : resolveCanopyCloudCredentialContext();
  const credentials = await resolveCredentials();
  if (!credentials.apiKey)
    throw new CanopyCloudClientError(
      'missing-api-key',
      'Sign in to use account MCP connections.',
    );
  const owner = credentialOwner(credentials);
  if (cache && cache.owner === owner && cache.expiresAt > Date.now())
    return structuredClone(cache.rows);
  const pendingKey = `${strict ? '1' : '0'}:${owner}`;
  const existing = pending.get(pendingKey);
  if (existing) return structuredClone(await existing);
  const startedGeneration = generation;
  const promise = (async (): Promise<AccountMcpConnection[]> => {
    await assertCanopyCloudCapability('mcp-connections-v1', credentials);
    const payload = await requestCanopyCloudJson<unknown>(
      '/api/v1/mcp-connections',
      { credentialContext: credentials },
    );
    if (
      !payload ||
      typeof payload !== 'object' ||
      !('connections' in payload) ||
      !Array.isArray(payload.connections) ||
      !payload.connections.every(isConnection)
    ) {
      throw new CanopyCloudClientError(
        'invalid-response',
        'Invalid account MCP connections response.',
      );
    }
    const current = await resolveCredentials();
    if (
      current.apiKey !== credentials.apiKey ||
      current.baseUrl !== credentials.baseUrl
    )
      throw new AccountMcpConnectionError('account-changed');
    const rows = payload.connections.map(projectConnection);
    if (generation === startedGeneration) {
      cache = { owner, rows, expiresAt: Date.now() + 60_000 };
      scopeAccountsListener?.(
        mcpScopeAccountsSnapshot(payload, credentials, rows),
      );
    }
    return rows;
  })();
  pending.set(pendingKey, promise);
  try {
    return structuredClone(await promise);
  } finally {
    if (pending.get(pendingKey) === promise) pending.delete(pendingKey);
  }
}

function matchConnection(
  rows: AccountMcpConnection[],
  target: AccountMcpConnectionTarget,
): AccountMcpConnection | undefined {
  return matchAccountMcpConnection(rows, target);
}

export async function findAccountMcpConnection(
  target: AccountMcpConnectionTarget,
): Promise<AccountMcpConnection | undefined> {
  return matchConnection(await listAccountMcpConnections(), target);
}

export async function getCachedAccountMcpConnection(
  target: AccountMcpConnectionTarget,
): Promise<AccountMcpConnection | undefined> {
  if (!cache || cache.expiresAt <= Date.now()) return undefined;
  try {
    const owner = credentialOwner(await resolveCanopyCloudCredentialContext());
    return cache?.owner === owner
      ? structuredClone(matchConnection(cache.rows, target))
      : undefined;
  } catch {
    return undefined;
  }
}

export async function accountMcpProxyBaseUrl(): Promise<string> {
  const credentials = await resolveCanopyCloudCredentialContext();
  await assertCanopyCloudCapability('mcp-proxy-v1', credentials);
  return credentials.baseUrl.replace(/\/$/, '');
}

export async function resolveAccountMcpProxyTarget(
  target: AccountMcpConnectionTarget,
): Promise<{ connection: AccountMcpConnection; upstreamUrl: string }> {
  const connection = await findAccountMcpConnection(target);
  if (!connection)
    throw new Error('Account MCP connection missing or ambiguous.');
  const unusable = accountMcpConnectionUnusableReason(connection);
  if (unusable !== null) throw new Error(unusable);
  const credentials = await resolveCanopyCloudCredentialContext();
  await assertCanopyCloudCapability('mcp-proxy-v1', credentials);
  return {
    connection,
    upstreamUrl: `${credentials.baseUrl.replace(/\/$/, '')}/api/v1/mcp-proxy/${encodeURIComponent(connection.routeId)}`,
  };
}

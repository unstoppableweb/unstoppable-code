import { AccountMcpConnectionError } from '@canopy/execution-engine/types/mcp-servers';
import {
  McpScopeAccountsListSchema,
  type McpScopeClaim,
} from '@canopy/protocol/canopy-core';
import { forgetAccountMcpServerAccounts } from '../mcp/account-mcp-server-accounts';
import {
  ACCOUNT_MCP_CLIENT_CREDENTIALS_REQUIRED,
  ACCOUNT_MCP_SIGN_IN_UNAVAILABLE,
  ACCOUNT_MCP_CONNECTION_EDIT_CAPABILITY,
  ACCOUNT_MCP_TOOLS_REAUTH_REQUIRED,
  isAccountMcpSignInPath,
} from '@canopy/protocol/mcp-servers';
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

/** Bumped by every invalidation: a daemon read across one is not kept. */
export function accountMcpConnectionsGeneration(): number {
  return generation;
}

/**
 * A full list the daemon answered main's readers (CAN-9911 S2): it renews
 * main's cache until 60 s after the cloud answered and hands its claims to the
 * "All projects" fills, as a list main fetched itself does. Only a list newer
 * than the cached one, for the account it was asked for, under no
 * invalidation since, is kept or handed on.
 */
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

/**
 * After an account is added, signed in, disconnected, renamed, made the
 * default or removed: drops the cached list, and the record of which account
 * each bound server name stands for, since that can change; its approvals
 * name none until the next bind records it again (CAN-6228). A plain list
 * refresh keeps the record.
 */
export function accountMcpConnectionsChanged(): void {
  invalidateAccountMcpConnections();
  forgetAccountMcpServerAccounts();
}

const CONNECTIONS_PATH = '/api/v1/mcp-connections';

/** Who a credential reads as: one cache, and one fill, per base URL and key. */
export function credentialOwner(
  credentials: Pick<CanopyCloudCredentialContext, 'baseUrl' | 'apiKey'>,
): string {
  return createHash('sha256')
    .update(JSON.stringify([credentials.baseUrl, credentials.apiKey]))
    .digest('hex');
}

/**
 * One fetched account list's "All projects" claims (CAN-7661), for the
 * signed-in Canopy account it names: `claims` to fill from, and
 * `storedClaims`, every claim whatever its account's state, for the Projects
 * editor (CAN-8553). `connectionIds` are every listed account, whatever its
 * state.
 */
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

/** Hands each account list fetched from the cloud to `listener`. */
export function subscribeMcpScopeAccounts(
  listener: (snapshot: McpScopeAccountsSnapshot | null) => unknown,
): void {
  scopeAccountsListener = listener;
}

/**
 * The claims a list response carries for the signed-in account, or null: a
 * cloud that predates "All projects" sends none, and a list for an account
 * this credential doesn't name, or doesn't know, is not this account's.
 */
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
    // A cloud that sends no stored claims shows the ones it fills from.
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

/** Only the public fields; never forward additional server payloads. */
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
    // Several accounts per connector (CAN-6226); absent from older clouds.
    ...(typeof row.label === 'string' && row.label ? { label: row.label } : {}),
    ...(typeof row.isDefault === 'boolean' ? { isDefault: row.isDefault } : {}),
  };
}

export async function startAccountMcpConnection(
  request: StartAccountMcpConnectionRequest,
): Promise<StartAccountMcpConnectionResponse> {
  // Bind the secret-bearing request to the account the caller captured it
  // under before anything leaves the process: resolve once, refuse a mismatch,
  // and send with exactly that credential context.
  const { expectedAccountId, browser, ...body } = request;
  const credentials = await resolveCanopyCloudCredentialContext();
  if (
    expectedAccountId !== undefined &&
    credentials.account?.id !== expectedAccountId
  )
    throw new AccountMcpConnectionError('account-changed');
  let payload: unknown;
  try {
    payload = await connectionRequest(
      '',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      credentials,
    );
  } catch (error) {
    // The server cannot register a client on its own; the caller collects the
    // user's own OAuth app. An older cloud sends `registration_unavailable`
    // without the setup the prompt shows.
    if (
      error instanceof CanopyCloudClientError &&
      (error.serverCode === ACCOUNT_MCP_CLIENT_CREDENTIALS_REQUIRED ||
        error.serverCode === 'registration_unavailable')
    )
      throw new AccountMcpConnectionError(
        'oauth-client-required',
        undefined,
        error.serverClientSetup ? { clientSetup: error.serverClientSetup } : {},
      );
    if (
      error instanceof CanopyCloudClientError &&
      error.serverCode === 'connection_limit_reached'
    )
      throw new AccountMcpConnectionError('connection-limit-reached');
    if (
      error instanceof CanopyCloudClientError &&
      error.serverCode === 'invalid_headers'
    )
      throw new AccountMcpConnectionError(
        'invalid-headers',
        error.serverHeader,
      );
    // Every other refusal the cloud names reaches the renderer by its code,
    // which it words in plain copy. `sign_in_unavailable` also says whether
    // the server signs in when added to this device instead.
    if (error instanceof CanopyCloudClientError && error.serverCode)
      throw new AccountMcpConnectionError('connect-refused', undefined, {
        serverCode: error.serverCode,
        ...(error.serverCode === ACCOUNT_MCP_SIGN_IN_UNAVAILABLE
          ? { desktopSignIn: error.serverDesktopSignIn === true }
          : {}),
      });
    throw error;
  }
  accountMcpConnectionsChanged();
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
    // The callback needs the browser signed in as this account, so open the
    // cloud's sign-in page through an auth link minted for the account the
    // start ran under; it sends that account on to the provider. An older
    // cloud names no sign-in page, and a browser that could not be opened at
    // all still gets the provider's page directly.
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
          // A signed-out fallback must satisfy the same origin and scheme
          // restrictions as a minted page, even with a malformed cloud base.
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
          } catch {
            // Invalid configuration cannot supply a trusted page; use the
            // already validated provider URL below.
          }
        }
      }
      // Minting is asynchronous: refuse to return an old account's consume
      // URL if the credential changed after the connection request completed.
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

/**
 * Opens an OAuth start's sign-in in the browser: the cloud's sign-in page
 * through an auth link minted for `credentials`' account when the cloud named
 * one, else, or when the browser could not be opened that way, the
 * provider's page directly. `authorizationUrl` is an https URL already
 * checked to carry no credentials.
 */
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
  signal?: AbortSignal,
  boundCredentials?: CanopyCloudCredentialContext,
): Promise<AccountMcpConnection> {
  return readConnection(
    await connectionRequest(
      `/${encodeURIComponent(id)}`,
      signal ? { signal } : {},
      boundCredentials,
    ),
  );
}

const SIGN_IN_ERROR_CODE = /^[a-z0-9_-]{1,64}$/i;

/**
 * The code a pending connection's last browser sign-in failed with. A
 * provider that answers the callback with `error` (the user denied consent,
 * a misconfigured client) leaves the connection PENDING and records the
 * mapped code (`access_denied`, `oauth_error`) in `lastError`; a start clears
 * it, so a code seen while awaiting belongs to this sign-in.
 */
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

/** Three seconds between polls, cut short by `signal`. */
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

/** Whether the signed-in cloud edits and removes connections. */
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

function editError(error: unknown): unknown {
  if (error instanceof CanopyCloudClientError) {
    if (error.code === 'unsupported-capability')
      return new AccountMcpConnectionError('edit-unavailable');
    if (error.serverCode === 'invalid_headers')
      return new AccountMcpConnectionError(
        'invalid-headers',
        error.serverHeader,
      );
    if (error.serverCode === 'invalid_url')
      return new AccountMcpConnectionError('invalid-url');
    if (error.serverCode === 'connection_limit_reached')
      return new AccountMcpConnectionError('connection-limit-reached');
  }
  return error;
}

export async function updateAccountMcpConnection(
  id: string,
  request: UpdateAccountMcpConnectionRequest,
  validateCurrent?: () => Promise<void>,
): Promise<AccountMcpConnection> {
  // A new token or header set is a secret: send it only under the account
  // the editor captured it for, exactly like a start.
  const { expectedAccountId, ...body } = request;
  const credentials = await resolveCanopyCloudCredentialContext();
  if (
    expectedAccountId !== undefined &&
    credentials.account?.id !== expectedAccountId
  )
    throw new AccountMcpConnectionError('account-changed');
  let payload: unknown;
  try {
    payload = await connectionRequest(
      `/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      credentials,
      true,
      validateCurrent,
    );
  } catch (error) {
    throw editError(error);
  } finally {
    accountMcpConnectionsChanged();
  }
  return readConnection(payload);
}

/**
 * Deletes the connection outright. A cloud without removal only disconnects
 * it, which wipes its sign-in but keeps the row. A connection the cloud no
 * longer has counts as removed, so a retried removal finishes.
 * `unlessConnected` is a sign-in's own cleanup, sent to its own route
 * (`POST …/{id}/abandon`): the cloud keeps a connection that connected
 * meanwhile, and a server without the route answers 404 and changes nothing.
 * Both answer `removed: false`; no request an older server could read as a
 * removal or a disconnect is ever sent for it.
 */
export async function removeAccountMcpConnection(
  id: string,
  { unlessConnected = false }: { unlessConnected?: boolean } = {},
  validateCurrent?: () => Promise<void>,
): Promise<{ removed: boolean }> {
  if (unlessConnected) return abandonAccountMcpConnection(id);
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
): Promise<{ removed: boolean }> {
  try {
    await connectionRequest(`/${encodeURIComponent(id)}/abandon`, {
      method: 'POST',
    });
    return { removed: true };
  } catch (error) {
    if (error instanceof CanopyCloudClientError) {
      // The connection is already gone.
      if (error.status === 404 && error.serverCode === 'not_found')
        return { removed: true };
      // It connected meanwhile, or the server has no such route.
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
    // IPC keeps only the message, so name the one outcome the UI acts on.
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

/**
 * Waits for a sign-in to leave PENDING. Every poll goes through `route`, the
 * daemon's `core.catalog.mcpAccount.get` (CAN-9913); the caller hands it in,
 * so this module never loads the route's Electron graph.
 */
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
    // Every owner read ends with the wait, so a stalled store never holds
    // the caller past its deadline.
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
    // Any committed change of key or account fences the wait, so a read
    // that finished across a sign-in never passes for the owner. Installed
    // first: a change while the owner is read fails closed.
    // A change aborts the wait as account-changed at once, cutting short a
    // poll or a pause; a change seen before the owner is known is compared
    // with it once read.
    type Entry = Parameters<
      Parameters<typeof subscribeCanopyCloudAccountChanges>[0]
    >[0];
    let fenceOwner: CanopyCloudCredentialContext | null = null;
    // The account signed in when the wait starts, read before any await.
    const started = peekCanopyCloudAccountId();
    // Latched by any change the start cannot vouch for, even one reverted
    // before the owner read returns (A, then B, then A again).
    // The latest change is also compared with the owner once read, so a
    // key replaced for the same account while the read ran ends the wait.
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
    // A store that can't be read throws its own error, never a sign-out.
    const strict = { preserveAccountReadErrors: true };
    const owner = await bounded(resolveCanopyCloudCredentialContext(strict));
    fenceOwner = owner;
    // A read that returns another account, or an unvouched change while it
    // ran, ends the wait.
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
    // Before and after every poll: an answer read across a switch or a
    // sign-out is never the new account's (CAN-9913).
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
    // The compatibility poll's guard before each attempt: never past the end.
    const beforeAttempt = async (): Promise<void> => {
      await assertOwner();
      controller.signal.throwIfAborted();
      if (Date.now() >= deadlineAt)
        throw new AccountMcpConnectionError('connection-timeout');
    };
    // Every poll is bound to the owner's account on the daemon; with no
    // account to bind, the wait ends instead of polling on main's key.
    const accountId = owner.account?.id;
    if (!accountId) throw new AccountMcpConnectionError('account-changed');
    let transientFailures = 0;
    for (;;) {
      controller.signal.throwIfAborted();
      await assertOwner();
      // Bound to the owner captured above, re-checked before each attempt.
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
      // An outage ends the wait; only a definite decline polls in process.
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
        // Two failed reads in a row poll again, as main's own GET retried.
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
      // Synchronously before the answer leaves: no change committed since,
      // and the wait has not ended even if its timer is late.
      fenced();
      if (Date.now() >= deadlineAt)
        throw new AccountMcpConnectionError('connection-timeout');
      // A refused sign-in stays PENDING; its code ends the wait at once, so
      // the caller words it instead of waiting out the timeout (CAN-4451).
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
    // A typed answer keeps its code; anything else past the end timed out.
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

/**
 * Credentials are checked even on cache hits; a sign-out cannot reuse rows.
 * With `preserveAccountReadErrors`, a credential store that can't be read
 * throws its own error, on the first read and on the revalidation alike,
 * instead of reading as signed out (`missing-api-key`).
 */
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
  // Strict and lenient reads only share an in-flight read of the same
  // strictness: a strict revalidation keeps storage errors (failing closed),
  // while a lenient one maps them to `missing-api-key` for device fallback.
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
    // A list a change made stale, such as a claim ended meanwhile, is
    // neither kept nor handed on: a newer read follows.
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

/** Explicit ids are authoritative. Curated keys never match names or URLs. */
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

/** Preflight reads only the current account's fresh cache; never starts a request. */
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

/**
 * The cloud's MCP proxy base (`<cloud>`, without a trailing slash) once the
 * signed-in cloud offers the proxy, for a route the caller already knows,
 * such as a shared connection's (CAN-6246).
 */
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

import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import { KeyedOutcomes } from '@canopy/core-runtime/node/operations/keyed-outcomes';
import {
  mcpAccountConnectFingerprint,
  mcpAccountConnectionSummary,
  type DaemonMcpAccountConnectParams,
  type DaemonMcpAccountConnectResult,
  CORE_CATALOG_MCP_ACCOUNT_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_ACCOUNT_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_ACCOUNT_GET_SIGN_IN_REVISION,
  CORE_CATALOG_MCP_ACCOUNT_SCHEMA_REVISIONS,
  MCP_ACCOUNT_AUTHORIZATION_URL_MAX_CHARS,
  MCP_ACCOUNT_COPY_SUMMARY_REVISION,
  McpScopeAccountsListSchema,
  mcpAccountSignInError,
  planMcpAccountCopySlots,
  type CORE_CATALOG_MCP_ACCOUNT_COPY_CODES,
  type McpAccountCopyDeviceServerParams,
  type McpAccountCopyDeviceServerResult,
  type McpAccountListResult,
} from '@canopy/protocol/canopy-core';
import {
  ACCOUNT_MCP_CLIENT_CREDENTIALS_REQUIRED,
  ACCOUNT_MCP_CONNECTION_EDIT_CAPABILITY,
  ACCOUNT_MCP_TOOLS_REAUTH_REQUIRED,
  accountMcpConnectionUnusableReason,
  isAccountMcpSignInPath,
  parseMcpExtraHeaders,
  type AccountMcpConnection,
  type AccountMcpUpstreamTool,
  type McpServerData,
} from '@canopy/protocol/mcp-servers';
import {
  applyCloudAccountHeader,
  assertExpectedCloudAccount,
  matchCloudAccountMcpConnection,
  type CloudAccountAuthority,
  type DaemonCloudEndpoint,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  MCP_ACCOUNT_PROBE_SIGN_IN_MESSAGE,
  computeMcpAccountConnectionRevision,
  type McpAccountProbeAuthStatus,
  type McpAccountProbeCustody,
  type McpAccountProbePort,
  type McpAccountProbeResolution,
} from '@canopy/core-runtime/node/catalog/mcp-servers';
import {
  ACCOUNT_MCP_PROXY_PATH,
  type AccountMcpProxyTransport,
} from './mcp-account-proxy';

/**
 * Reads at most `maxBytes` of a response body; larger bodies are cancelled.
 */
async function readBoundedText(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) {
    return { text: '', truncated: false };
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      const chunk = next.value;
      if (total + chunk.byteLength > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { text: '', truncated: true };
      }
      chunks.push(chunk);
      total += chunk.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {
    text: new TextDecoder().decode(merged),
    truncated: false,
  };
}

const CONNECTIONS_PATH = '/api/v1/mcp-connections';
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_SUCCESS_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_ERROR_RESPONSE_BYTES = 16 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Connect and device copy share the proven peer's grant with the separate
// MCP server management module that serves editor starts and updates.
const {
  'core.integration.mcpAccount.connect': DAEMON_CONNECT_DEF,
  'core.catalog.mcpAccount.copyDeviceServer': DAEMON_COPY_DEF,
  'core.catalog.mcpAccount.remove': DAEMON_REMOVE_DEF,
  'core.catalog.mcpAccount.disconnect': DAEMON_DISCONNECT_DEF,
  'core.catalog.mcpAccount.tools.set': DAEMON_TOOLS_SET_DEF,
} = CORE_CATALOG_MCP_ACCOUNT_INSTRUCTION_DEFINITIONS;

/** No cloud authority or endpoint is composed: nothing was sent. */
function hostUnattached(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: 'core.catalog.mcpAccount.hostUnattached',
    message: 'Cloud account is not attached to this daemon.',
    retry: { kind: 'never' },
  });
}

/** No credential is held: nothing was sent. */
function notProvisioned(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: 'core.catalog.mcpAccount.notProvisioned',
    message: 'Cloud account not provisioned on this daemon.',
    retry: { kind: 'never' },
  });
}

/**
 * A sign-in await's poll (get revision 2) whose custody could not be read,
 * or whose cloud answered 5xx: nothing to fall back to, try again (CAN-9913).
 */
function awaitPollUnavailable(
  code?: 'core.catalog.mcpAccount.connectionFailed',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    ...(code ? { code } : {}),
    message: 'Cloud account unavailable. Try again in a moment.',
    retry: { kind: 'same_request' },
  });
}

function accountUnavailableError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    code: 'core.catalog.mcpAccount.accountUnavailable',
    message: 'Cloud account unavailable.',
    retry: { kind: 'never' },
  });
}

function connectionFailedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'invalid_argument',
    code: 'core.catalog.mcpAccount.connectionFailed',
    message: 'MCP connection request failed.',
    retry: { kind: 'never' },
  });
}

/** The call named no account, or another account's credential is held. */
function accountMismatchError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.catalog.mcpAccount.accountMismatch',
    message:
      "The background service's cloud account is not the signed-in account.",
    retry: { kind: 'never' },
  });
}

/** The cloud does not offer the connections API: nothing was sent to it. */
function capabilityUnavailableError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: 'core.catalog.mcpAccount.capabilityUnavailable',
    message: 'This cloud does not offer account MCP connections.',
    retry: { kind: 'never' },
  });
}

/**
 * A write reached the cloud but its result is unknown: the reply was lost, the
 * request timed out or was aborted after it was sent, the cloud or a gateway
 * answered a 5xx, the
 * acknowledgement could not be read, or the credential changed while the reply
 * was read. Neither failure nor success, and never retried (CAN-9911 S12).
 */
function outcomeUnknownError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.catalog.mcpAccount.outcomeUnknown',
    message:
      'The MCP connection change may have completed. Refresh before trying again.',
    retry: { kind: 'never' },
  });
}

/**
 * A server error answering a write that was sent: the cloud may have committed
 * before failing (its route answers a generic 500 for any unexpected error),
 * or a gateway gave up waiting on it. No 5xx proves that nothing changed.
 */
function serverErrorStatus(status: number): boolean {
  return status >= 500 && status <= 599;
}

/** The call's own bounds: its signal and the caller's absolute deadline. */
type CallBounds = {
  readonly signal: AbortSignal;
  readonly deadlineAt?: number;
};

function callBounds(context: CanopyHandlerContext): CallBounds {
  const deadlineAt = context.metadata?.deadlineAt
    ? Date.parse(context.metadata.deadlineAt)
    : Number.NaN;
  return Number.isFinite(deadlineAt)
    ? { signal: context.signal, deadlineAt }
    : { signal: context.signal };
}

/**
 * Checked immediately before a cloud request leaves: a call whose caller gave
 * up, or whose deadline passed while it waited, never starts a cloud change
 * (CAN-9911 S12). Nothing was sent, so this is a refusal, not an unknown.
 */
function assertCallLive(call: CallBounds | undefined): void {
  if (call?.signal.aborted)
    throw new CanopyOperationError({
      kind: 'cancelled',
      message: 'The operation was cancelled.',
      retry: { kind: 'never' },
    });
  if (call?.deadlineAt !== undefined && Date.now() >= call.deadlineAt)
    throw new CanopyOperationError({
      kind: 'deadline_exceeded',
      message: 'The operation deadline was exceeded.',
      retry: { kind: 'never' },
    });
}

function notFoundError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    message: 'MCP account connection not found.',
    retry: { kind: 'never' },
  });
}

type CloudCredentials = {
  readonly apiKey: string;
  /** The custody account and credential generation the list cache keys on. */
  readonly cacheKey: string;
  /** Throws unless the credential this request started with is still held. */
  readonly assertCurrent: () => Promise<void>;
  /** Fences a 401 to the credential generation the request used. */
  readonly rejected: () => Promise<void>;
  /**
   * Whether `rejected` records the rejection (CAN-10372): a status read's
   * does not, so an evicting caller never shares its in-flight list read.
   */
  readonly evicts: boolean;
};

type McpAccountAuthority = Pick<
  CloudAccountAuthority,
  'read' | 'recordCredentialRejected'
>;

interface McpAccountManagementPort {
  invalidate(): void;
  capabilities(context: CanopyHandlerContext): Promise<readonly string[]>;
}

// A daemon has one list cache per authority. Bind its invalidator and
// discovery to that exact instance, never to a process-wide active account.
const managementPorts = new WeakMap<
  McpAccountAuthority,
  McpAccountManagementPort
>();

export function mcpAccountManagementFor(
  authority: McpAccountAuthority,
): McpAccountManagementPort | undefined {
  return managementPorts.get(authority);
}

async function requireApiKey(
  authority: McpAccountAuthority,
  metadata: CanopyHandlerContext['metadata'],
  awaitPoll = false,
): Promise<CloudCredentials> {
  const read = await authority.read();
  // Unreadable custody is not a missing credential: an await's poll must
  // not read as a decline that main answers with its own (CAN-9913).
  if (read.kind === 'unavailable' && awaitPoll) throw awaitPollUnavailable();
  if (read.kind !== 'ok' || !read.record?.apiKey) throw notProvisioned();
  // Before any cloud call, and before the session check so a stale record
  // of another account still answers the pre-effect mismatch: never act
  // under an account the caller did not name. A call that names no account
  // is refused too, so no peer can run these ops unbound (CAN-9911).
  if (!metadata?.expectedCloudAccountId?.trim()) throw accountMismatchError();
  assertExpectedCloudAccount(
    metadata,
    read.record.accountId,
    'core.catalog.mcpAccount.accountMismatch',
  );
  if (read.sessionExpired) throw accountUnavailableError();
  const { apiKey } = read.record;
  const { credentialGeneration } = read;
  return {
    apiKey,
    cacheKey: JSON.stringify([read.record.accountId, credentialGeneration]),
    assertCurrent: async () => {
      const current = await authority.read();
      if (current.kind === 'unavailable' && awaitPoll)
        throw awaitPollUnavailable();
      if (
        current.kind !== 'ok' ||
        current.sessionExpired ||
        current.credentialGeneration !== credentialGeneration ||
        current.record?.apiKey !== apiKey
      )
        throw accountUnavailableError();
    },
    rejected: async () => {
      await authority
        .recordCredentialRejected(credentialGeneration, 'rejected')
        .catch(() => undefined);
    },
    evicts: true,
  };
}

type CustodyRead = Awaited<ReturnType<McpAccountAuthority['read']>>;

/**
 * `accountUnavailableError`, for custody replaced or signed out while an
 * account probe's list read ran (CAN-10372): the probe asks for sign-in.
 */
class CustodyChangedError extends CanopyOperationError {}

function custodyChangedError(): CustodyChangedError {
  return new CustodyChangedError({
    kind: 'invalid_argument',
    code: 'core.catalog.mcpAccount.accountUnavailable',
    message: 'Cloud account unavailable.',
    retry: { kind: 'never' },
  });
}

/**
 * Credentials for the account probes' own list reads (CAN-10372), with no
 * caller binding: the caller's account, when named, is checked by the
 * caller. A status read never records a rejection (`evict` false).
 */
function custodyCredentials(
  authority: McpAccountAuthority,
  read: CustodyRead,
  evict: boolean,
): CloudCredentials | null {
  if (read.kind !== 'ok' || !read.record?.apiKey || read.sessionExpired)
    return null;
  const { apiKey, accountId } = read.record;
  const { credentialGeneration } = read;
  return {
    apiKey,
    // As `requireApiKey` keys it, so both share one list cache entry.
    cacheKey: JSON.stringify([accountId, credentialGeneration]),
    assertCurrent: async () => {
      const current = await authority.read();
      if (current.kind === 'unavailable') throw accountUnavailableError();
      if (
        current.kind !== 'ok' ||
        current.sessionExpired ||
        current.credentialGeneration !== credentialGeneration ||
        current.record?.apiKey !== apiKey
      )
        throw custodyChangedError();
    },
    rejected: async () => {
      if (!evict) return;
      await authority
        .recordCredentialRejected(credentialGeneration, 'rejected')
        .catch(() => undefined);
    },
    evicts: evict,
  };
}

/** Main's copy for each account probe refusal (CAN-10372). */
const ACCOUNT_PROBE_COPY = {
  signIn: MCP_ACCOUNT_PROBE_SIGN_IN_MESSAGE,
  custodyUnreadable: 'Cloud account unavailable. Try again in a moment.',
  missing: 'Account MCP connection missing or ambiguous.',
  listFailed: 'MCP connection request failed.',
} as const;

const MCP_PROXY_CAPABILITY = 'mcp-proxy-v1';

/** Main's `assertCanopyCloudCapability` copy for a cloud without the proxy. */
function noProxyCopy(cloudDisplayName: string): string {
  return `${cloudDisplayName} does not support ${MCP_PROXY_CAPABILITY}.`;
}

/** How long one status row waits for the connection list (CAN-10372). */
const STATUS_READ_BUDGET_MS = 5_000;
/** How long a failed or late status read answers not_connected at once. */
const STATUS_FAILURE_HOLD_MS = 30_000;

function storedCapabilities(read: CustodyRead): readonly string[] {
  if (read.kind !== 'ok' || !read.record) return [];
  const capabilities: unknown = read.record.entry['capabilities'];
  return Array.isArray(capabilities)
    ? capabilities.filter((cap): cap is string => typeof cap === 'string')
    : [];
}

type CloudRequest = {
  readonly path: string;
  readonly method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  readonly body?: string;
  /** A 2xx body the handler reads must be JSON; others may be empty or text. */
  readonly expectJson?: boolean;
  /**
   * The request changes cloud state. Once it may have been sent, anything
   * short of a readable answer is `outcomeUnknown`, never a failure.
   */
  readonly effect?: boolean;
  readonly markDispatched?: () => void;
};

async function cloudJson(
  fetcher: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>,
  baseUrl: string,
  credentials: CloudCredentials,
  call: CallBounds | undefined,
  request: CloudRequest,
): Promise<{ status: number; body: unknown }> {
  const {
    path,
    method = 'GET',
    body,
    expectJson = false,
    effect = false,
  } = request;
  const headers = new Headers({ Accept: 'application/json' });
  applyCloudAccountHeader(headers, credentials.apiKey);
  if (body !== undefined) headers.set('Content-Type', 'application/json');
  // Generation fence before the effect: never send a credential that was
  // replaced or signed out after this request read it.
  await credentials.assertCurrent();
  assertCallLive(call);
  // From here a write may have reached the cloud: a lost reply, a timeout or
  // an abort leaves its result unknown, never failed (CAN-9911 S12).
  const afterSend = (error: unknown): never => {
    throw effect ? outcomeUnknownError() : error;
  };
  const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let response: Response;
  try {
    request.markDispatched?.();
    response = await fetcher(`${baseUrl}${path}`, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      redirect: 'error',
      signal: call ? AbortSignal.any([call.signal, deadline]) : deadline,
    });
  } catch (error) {
    return afterSend(error);
  }
  if (response.status === 401 || response.status === 403) {
    void response.body?.cancel().catch(() => undefined);
    if (response.status === 401) await credentials.rejected();
    throw accountUnavailableError();
  }
  if (effect && serverErrorStatus(response.status)) {
    void response.body?.cancel().catch(() => undefined);
    throw outcomeUnknownError();
  }
  const ok = response.status >= 200 && response.status <= 299;
  const { text, truncated } = await readBoundedText(
    response,
    ok ? MAX_SUCCESS_RESPONSE_BYTES : MAX_ERROR_RESPONSE_BYTES,
  ).catch(afterSend);
  let parsed: unknown = null;
  let malformed = truncated;
  if (!truncated && text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      malformed = true;
    }
  }
  // Generation fence after the effect: an answer read under a replaced
  // credential is never returned as the current account's. A write it
  // already sent has an unknown result rather than a failed one.
  await credentials.assertCurrent().catch(afterSend);
  if (ok && expectJson && (malformed || !text.trim()))
    throw effect ? outcomeUnknownError() : connectionFailedError();
  return { status: response.status, body: parsed };
}

const MCP_CONNECTIONS_CAPABILITY = 'mcp-connections-v1';

/**
 * The cloud's advertised capabilities. Only an answer decides: a cloud
 * without the discovery route (404) advertises none; a transport failure,
 * an error status, or a body without a string `capabilities` list is no
 * answer, so the call refuses before any effect instead of guessing, which
 * could turn a removal into a disconnect (CAN-9911 S12).
 */
async function discoverCapabilities(
  fetcher: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>,
  baseUrl: string,
  wellKnownNamespace: string,
  credentials: CloudCredentials,
  call: CallBounds | undefined,
  awaitPoll = false,
): Promise<readonly string[]> {
  // An await's poll may try a lost reply or a 5xx again (CAN-9913).
  const failed = (): CanopyOperationError =>
    awaitPoll
      ? awaitPollUnavailable('core.catalog.mcpAccount.connectionFailed')
      : connectionFailedError();
  let answer: { status: number; body: unknown };
  try {
    answer = await cloudJson(fetcher, baseUrl, credentials, call, {
      path: `/.well-known/${wellKnownNamespace}`,
    });
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    throw failed();
  }
  if (answer.status === 404) return [];
  if (serverErrorStatus(answer.status)) throw failed();
  if (answer.status < 200 || answer.status > 299 || !isRecord(answer.body))
    throw connectionFailedError();
  const caps: unknown = answer.body.capabilities;
  if (
    !Array.isArray(caps) ||
    !caps.every((cap): cap is string => typeof cap === 'string')
  )
    throw connectionFailedError();
  return caps;
}

function readConnectionFromPayload(payload: unknown): AccountMcpConnection {
  if (!isRecord(payload) || !('connection' in payload))
    throw accountUnavailableError();
  return projectConnection(payload.connection);
}

function isConnectionStatus(
  value: unknown,
): value is AccountMcpConnection['status'] {
  return (
    value === 'PENDING' ||
    value === 'CONNECTED' ||
    value === 'REAUTH_REQUIRED' ||
    value === 'DISCONNECTED'
  );
}

function projectConnection(raw: unknown): AccountMcpConnection {
  if (!isRecord(raw)) throw accountUnavailableError();
  const record = raw;
  if (
    typeof record.id !== 'string' ||
    typeof record.serverKey !== 'string' ||
    typeof record.configId !== 'string' ||
    typeof record.displayName !== 'string' ||
    typeof record.routeId !== 'string' ||
    !/^[a-zA-Z0-9_-]+$/.test(record.routeId) ||
    !isConnectionStatus(record.status) ||
    !('enabledTools' in record) ||
    (record.enabledTools !== null &&
      !(
        Array.isArray(record.enabledTools) &&
        record.enabledTools.every((tool) => typeof tool === 'string')
      )) ||
    (record.kind !== 'CURATED' && record.kind !== 'CUSTOM') ||
    // Present optional fields must be well formed, as main requires.
    (record.authMode !== undefined &&
      record.authMode !== 'OAUTH' &&
      record.authMode !== 'BEARER' &&
      record.authMode !== 'NONE') ||
    (record.upstreamHost !== undefined &&
      typeof record.upstreamHost !== 'string') ||
    (record.hasExtraHeaders !== undefined &&
      typeof record.hasExtraHeaders !== 'boolean') ||
    (record.enabled !== undefined && typeof record.enabled !== 'boolean')
  )
    throw accountUnavailableError();
  const enabledTools: string[] | null =
    record.enabledTools === null
      ? null
      : record.enabledTools.filter(
          (tool: unknown): tool is string => typeof tool === 'string',
        );
  return {
    id: record.id,
    serverKey: record.serverKey,
    configId: record.configId,
    displayName: record.displayName,
    status: record.status,
    routeId: record.routeId,
    enabledTools,
    kind: record.kind,
    ...(record.authMode === 'OAUTH' ||
    record.authMode === 'BEARER' ||
    record.authMode === 'NONE'
      ? { authMode: record.authMode }
      : {}),
    ...(typeof record.upstreamHost === 'string' && record.upstreamHost
      ? { upstreamHost: record.upstreamHost }
      : {}),
    ...(typeof record.hasExtraHeaders === 'boolean'
      ? { hasExtraHeaders: record.hasExtraHeaders }
      : {}),
    ...(typeof record.enabled === 'boolean' ? { enabled: record.enabled } : {}),
    ...(typeof record.label === 'string' && record.label
      ? { label: record.label }
      : {}),
    ...(typeof record.isDefault === 'boolean'
      ? { isDefault: record.isDefault }
      : {}),
  };
}

type ConnectionSummary = Omit<AccountMcpConnection, 'routeId' | 'enabledTools'>;

/**
 * A list row as main lists it: validated like a single connection (a
 * malformed row fails the whole list, as in process) and cut to main's
 * non-secret 11-field summary (CAN-9911 S12).
 */
function projectConnectionSummary(raw: unknown): ConnectionSummary {
  const {
    id,
    serverKey,
    configId,
    displayName,
    status,
    kind,
    authMode,
    upstreamHost,
    hasExtraHeaders,
    label,
    isDefault,
  } = projectConnection(raw);
  return {
    id,
    serverKey,
    configId,
    displayName,
    status,
    kind,
    ...(authMode === undefined ? {} : { authMode }),
    ...(upstreamHost === undefined ? {} : { upstreamHost }),
    ...(hasExtraHeaders === undefined ? {} : { hasExtraHeaders }),
    ...(label ? { label } : {}),
    ...(isDefault === undefined ? {} : { isDefault }),
  };
}

/** How long a full list answers main's readers (as main's own cache). */
const LIST_CACHE_TTL_MS = 60_000;

type CachedList = {
  readonly rows: AccountMcpConnection[];
  readonly scopeAccounts?: McpAccountListResult['scopeAccounts'];
  readonly fetchedAt: number;
  /** The cloud's capabilities, read live just before the list. */
  readonly capabilities: readonly string[];
};

/** The claims a list carries; none when the cloud sent none or bad ones. */
function readScopeAccounts(
  body: Record<string, unknown>,
): McpAccountListResult['scopeAccounts'] {
  const parsed = McpScopeAccountsListSchema.safeParse(body.scopeAccounts);
  return parsed.success ? parsed.data : undefined;
}

type CopyCode = (typeof CORE_CATALOG_MCP_ACCOUNT_COPY_CODES)[number];

function copyRefused(
  kind:
    | 'invalid_argument'
    | 'failed_precondition'
    | 'conflict'
    | 'resource_exhausted',
  code: CopyCode,
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    code,
    message,
    retry: { kind: 'never' },
  });
}

function sameUrl(left: string | undefined, right: string): boolean {
  if (left === undefined) return false;
  try {
    return new URL(left).href === new URL(right).href;
  } catch {
    return false;
  }
}

/**
 * The consented slots' values from the daemon's own store, as the cloud start
 * takes them (CAN-6176 D15). Refuses, before anything is sent, a server or
 * configuration that is gone, a server that no longer connects to the URL the
 * person saw, path included, and a slot that is another configuration's or
 * no longer stored. OAuth tokens, the OAuth client secret and a command
 * server's environment have no slot and are never sent (D16, 3.7).
 */
function resolveCopySecrets(
  server: McpServerData | null,
  params: McpAccountCopyDeviceServerParams,
): { headers?: Record<string, string>; bearerToken?: string } {
  const config = server?.configs.find((item) => item.id === params.configId);
  if (!server || config === undefined)
    throw copyRefused(
      'failed_precondition',
      'core.catalog.mcpAccount.secretSlotRefused',
      'This server or its configuration is no longer on this computer.',
    );
  const { definition } = server;
  if (definition.type !== 'http' || !sameUrl(definition.url, params.customUrl))
    throw copyRefused(
      'failed_precondition',
      'core.catalog.mcpAccount.secretSlotRefused',
      'This server no longer connects where its saved secrets were saved for. Check its URL.',
    );
  const stored = new Map<string, string>([
    ...Object.entries(definition.headers ?? {}).map(
      ([name, value]): [string, string] => [
        `definition/headers/${name}`,
        value,
      ],
    ),
    ...Object.entries(config.extraHeaders).map(
      ([name, value]): [string, string] => [
        `config/${config.id}/extraHeaders/${name}`,
        value,
      ],
    ),
    ...(config.authToken === undefined
      ? []
      : [[`config/${config.id}/authToken`, config.authToken] as const]),
  ]);
  const slotRefused = (): CanopyOperationError =>
    copyRefused(
      'failed_precondition',
      'core.catalog.mcpAccount.secretSlotRefused',
      'A saved secret changed or was removed. Reload and choose again.',
    );
  const plan = planMcpAccountCopySlots(params.configId, params.secretSlots);
  if (plan === null) throw slotRefused();
  // Every consented slot, before header precedence drops an overridden one:
  // a removed definition header still refuses under a same-name override.
  if (params.secretSlots.some((slot) => !stored.has(slot))) throw slotRefused();
  const value = (slot: string): string => {
    const found = stored.get(slot);
    if (found === undefined) throw slotRefused();
    return found;
  };
  const bearerToken =
    plan.bearerTokenSlot === undefined
      ? undefined
      : value(plan.bearerTokenSlot);
  const token = bearerToken === undefined ? {} : { bearerToken };
  if (plan.headers.length === 0) return token;
  const headers = parseMcpExtraHeaders(
    Object.fromEntries(
      plan.headers.map(({ slot, name }): [string, string] => [
        name,
        value(slot),
      ]),
    ),
  );
  if (headers === null)
    throw copyRefused(
      'invalid_argument',
      'core.catalog.mcpAccount.invalidHeaders',
      "This server's saved headers can't be copied to your cloud account.",
    );
  return { headers, ...token };
}

// The cloud may reflect a credential even in a field named "header".
// Only a known code selects local, fixed wording.
function copyStartRefusal(body: unknown, pinned = false): CanopyOperationError {
  const nested = isRecord(body) && isRecord(body.error) ? body.error : null;
  const serverCode =
    typeof nested?.code === 'string'
      ? nested.code
      : isRecord(body) && typeof body.code === 'string'
        ? body.code
        : undefined;
  if (pinned && serverCode === 'invalid_url')
    return new CanopyOperationError({
      kind: 'conflict',
      code: 'core.catalog.mcpAccount.invalidUrl',
      message: 'This server’s endpoints changed. Try again.',
      retry: { kind: 'never' },
    });
  switch (serverCode) {
    case undefined:
      return connectionFailedError();
    case ACCOUNT_MCP_CLIENT_CREDENTIALS_REQUIRED:
    case 'registration_unavailable':
      return copyRefused(
        'failed_precondition',
        'core.catalog.mcpAccount.oauthClientRequired',
        'This server needs its OAuth client ID. Connect again.',
      );
    case 'connection_limit_reached':
      return copyRefused(
        'resource_exhausted',
        'core.catalog.mcpAccount.connectionLimitReached',
        'Your cloud account has reached its server limit. Disconnect one to add another.',
      );
    case 'invalid_headers':
      return copyRefused(
        'invalid_argument',
        'core.catalog.mcpAccount.invalidHeaders',
        "Your cloud account couldn't store this server's headers. Check them and try again.",
      );
    case 'connection_busy':
      return copyRefused(
        'conflict',
        'core.catalog.mcpAccount.busy',
        'Could not connect. Try again.',
      );
    default:
      return copyRefused(
        'failed_precondition',
        'core.catalog.mcpAccount.connectRefused',
        'Could not connect. Try again.',
      );
  }
}

type StartSecrets = Pick<
  DaemonMcpAccountConnectParams,
  'headers' | 'bearerToken' | 'oauthClient'
>;
const CLOUD_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Cloud serializes the canonical MCP URL or its origin as the OAuth audience.
// Mask only the already public hostname in exact resource fields. Keep the
// raw encoding of every other field, including duplicate parameters.
function maskApprovedResourceHost(url: URL, customUrl?: string): void {
  if (!customUrl || !url.searchParams.has('resource')) return;
  const approved = URL.parse(customUrl);
  if (
    !approved ||
    approved.protocol !== 'https:' ||
    approved.username ||
    approved.password
  )
    return;
  approved.hash = '';
  const replacements = new Map<string, string>();
  for (const resource of [approved, new URL(approved.origin)]) {
    const field = new URLSearchParams({ resource: resource.href }).toString();
    resource.hostname = 'x';
    replacements.set(
      field,
      new URLSearchParams({ resource: resource.href }).toString(),
    );
  }
  url.search = url.search
    .slice(1)
    .split('&')
    .map((field) => replacements.get(field) ?? field)
    .join('&');
}

type StartRequest = StartSecrets &
  Pick<DaemonMcpAccountConnectParams, 'serverKey' | 'customUrl'>;

// Cloud has already acted. A malformed receipt leaves the outcome unknown.
function startAnswer(
  body: unknown,
  request: StartRequest,
): DaemonMcpAccountConnectResult;
function startAnswer(
  body: unknown,
  request: StartRequest,
  fullRow: boolean,
): McpAccountCopyDeviceServerResult;
function startAnswer(
  body: unknown,
  request: StartRequest,
  fullRow = false,
): McpAccountCopyDeviceServerResult {
  if (isRecord(body) && typeof body.authorizationUrl === 'string') {
    let url: URL;
    try {
      url = new URL(body.authorizationUrl);
    } catch {
      throw outcomeUnknownError();
    }
    const authorizationUrl = url.toString();
    // Measured after normalization, which can lengthen it.
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      authorizationUrl.length > MCP_ACCOUNT_AUTHORIZATION_URL_MAX_CHARS
    )
      throw outcomeUnknownError();
    const signInPath = isAccountMcpSignInPath(body.signInPath)
      ? body.signInPath
      : undefined;
    // Inspect a masked query only after retaining the original login URL.
    maskApprovedResourceHost(url, request.customUrl);
    const fields = [
      url.href,
      url.hostname,
      ...url.hostname.split('.'),
      ...url.pathname.split('/'),
      url.hash.slice(1),
    ];
    url.searchParams.forEach((value, key) => fields.push(key, value));
    if (signInPath) {
      const login = new URL(signInPath, 'https://sign-in.invalid');
      fields.push(signInPath, login.searchParams.get('state') ?? '');
    }
    assertNoSecretEcho(fields, request);
    return { authorizationUrl, ...(signInPath && { signInPath }) };
  }
  let connection: AccountMcpConnection;
  try {
    connection = readConnectionFromPayload(body);
  } catch {
    throw outcomeUnknownError();
  }
  // Cloud allocates a public UUID and, for new custom servers, an independent
  // random UUID. A reconnect must return the exact key that was requested.
  const { id, serverKey } = connection;
  const customId = serverKey.slice('custom:'.length);
  if (
    !CLOUD_UUID.test(id) ||
    (request.serverKey !== undefined
      ? serverKey !== request.serverKey
      : !serverKey.startsWith('custom:') || !CLOUD_UUID.test(customId))
  )
    throw outcomeUnknownError();
  // Compare whole identifiers only. Fixed syntax and random UUID fragments
  // routinely contain short header values, e.g. "us" in "custom:".
  const values = secretValues(request);
  if (
    values.has(id) ||
    values.has(serverKey) ||
    (serverKey.startsWith('custom:') && values.has(customId))
  )
    throw outcomeUnknownError();
  if (!fullRow) return mcpAccountConnectionSummary(connection);
  // A revision-1 device copy caller still expects the original full row.
  assertNoSecretEcho(
    [
      connection.configId,
      connection.displayName,
      connection.routeId,
      connection.label ?? '',
      connection.upstreamHost ?? '',
      ...(connection.enabledTools ?? []),
    ],
    request,
  );
  return { connection };
}

function secretValues(secrets: StartSecrets): Set<string> {
  const values = new Set(Object.values(secrets.headers ?? {}));
  values.delete('');
  if (secrets.bearerToken) values.add(secrets.bearerToken);
  if (secrets.oauthClient?.clientSecret)
    values.add(secrets.oauthClient.clientSecret);
  return values;
}

// Check raw and percent-decoded answers. Match short header values only as
// complete components, never as fragments of a host, query, path or label.
function assertNoSecretEcho(
  fields: readonly string[],
  secrets: StartSecrets,
): void {
  const values = secretValues(secrets);
  if (!values.size) return;
  // Tokens, client secrets and longer header values can also be embedded
  // inside a larger string. Short header values must occupy a whole field.
  const embedded = [...values].filter(
    (value) =>
      value.length >= 8 ||
      value === secrets.bearerToken ||
      value === secrets.oauthClient?.clientSecret,
  );
  const matches = (text: string): boolean =>
    values.has(text) || embedded.some((value) => text.includes(value));
  for (const field of fields) {
    if (matches(field)) throw outcomeUnknownError();
    if (/%[a-f0-9]{2}/i.test(field)) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(field);
      } catch {
        throw outcomeUnknownError();
      }
      if (matches(decoded)) throw outcomeUnknownError();
    }
  }
}

export interface DaemonMcpAccountOptions {
  authority?: McpAccountAuthority;
  cloud?: DaemonCloudEndpoint | null;
  fetch?: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>;
  /**
   * A device server from the daemon's own MCP server store, secret values
   * included; null when it is not stored (CAN-10237).
   */
  readDeviceServer?: (serverId: string) => Promise<McpServerData | null>;
  /**
   * The credentialed transport to the Cloud MCP proxy (CAN-10372). Without
   * it, no account probe port is composed.
   */
  proxy?: AccountMcpProxyTransport;
  /** The build brand's Cloud name in probe refusals, as main names it. */
  cloudDisplayName?: string;
}

export function createDaemonMcpAccountOps(
  options?: DaemonMcpAccountOptions,
): RuntimeModule {
  return createDaemonMcpAccountServices(options).module;
}

/**
 * The `core.catalog.mcpAccount` module and, with a proxy transport, the
 * account probe port the MCP server module uses (CAN-10372). The status list
 * shares the module's 60 s connection cache; probes read the cloud fresh.
 */
export function createDaemonMcpAccountServices(
  options?: DaemonMcpAccountOptions,
): {
  readonly module: RuntimeModule;
  readonly probe: McpAccountProbePort | undefined;
} {
  const connects = new KeyedOutcomes<DaemonMcpAccountConnectResult>({
    reusedError: (): CanopyOperationError =>
      new CanopyOperationError({
        kind: 'conflict',
        code: 'core.catalog.mcpAccount.keyReused',
        message: 'This request key was already used for another connection.',
        retry: { kind: 'never' },
      }),
  });
  const authority = options?.authority;
  const cloud = options?.cloud ?? null;
  const readDeviceServer = options?.readDeviceServer;
  const cloudFetch: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response> = options?.fetch ?? fetch;
  // Every cloud write (remove, disconnect, tools.set) drops main's list
  // cache before it is sent and again once the cloud answered (CAN-9911 S2).
  const fetcher = (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    if ((init?.method ?? 'GET') === 'GET') return cloudFetch(input, init);
    dropListCache();
    return cloudFetch(input, init).finally(dropListCache);
  };

  if (authority)
    managementPorts.set(authority, {
      invalidate: dropListCache,
      capabilities: async (context) =>
        (await requireCloud(context)).capabilities,
    });

  async function requireCloud(
    context: CanopyHandlerContext,
    awaitPoll = false,
    boundCredentials?: CloudCredentials,
  ): Promise<{
    credentials: CloudCredentials;
    baseUrl: string;
    capabilities: readonly string[];
  }> {
    if (!authority || !cloud) throw hostUnattached();
    const credentials =
      boundCredentials ??
      (await requireApiKey(authority, context.metadata, awaitPoll));
    const capabilities = await discoverCapabilities(
      fetcher,
      cloud.baseUrl,
      cloud.wellKnownNamespace,
      credentials,
      callBounds(context),
      awaitPoll,
    );
    // The connections API itself, as main checks before every request: a
    // cloud without it gets no request, and main answers in process.
    if (!capabilities.includes(MCP_CONNECTIONS_CAPABILITY))
      throw capabilityUnavailableError();
    return { credentials, baseUrl: cloud.baseUrl, capabilities };
  }

  // Main's 60 s per-account list cache, kept here for main's own readers
  // (CAN-9911 S2) and the status list (CAN-10372): one entry and one
  // in-flight read for the custody account. Every mcpAccount write, and a
  // read under another account or credential, drops it; a read started
  // before a drop is neither kept nor shared. Account probes never use it.
  let listGeneration = 0;
  let listCache: { key: string; expiresAt: number; list: CachedList } | null =
    null;
  let listPending: {
    key: string;
    generation: number;
    /** The starting caller's `rejected` records a 401 (CAN-10372). */
    evicts: boolean;
    promise: Promise<CachedList>;
  } | null = null;
  function dropListCache(): void {
    listGeneration += 1;
    listCache = null;
    listPending = null;
  }

  /**
   * One cloud read, kept nowhere. A shared read (`call` undefined) is bound
   * by the cloud's own timeout, not by the caller that started it, so no
   * caller's cancel fails another's; a caller's own read runs on its signal
   * and deadline.
   */
  async function readList(
    cloud: DaemonCloudEndpoint,
    credentials: CloudCredentials,
    call?: CallBounds,
  ): Promise<CachedList> {
    const capabilities = await discoverCapabilities(
      fetcher,
      cloud.baseUrl,
      cloud.wellKnownNamespace,
      credentials,
      call,
    );
    if (!capabilities.includes(MCP_CONNECTIONS_CAPABILITY))
      throw capabilityUnavailableError();
    const { status, body } = await cloudJson(
      fetcher,
      cloud.baseUrl,
      credentials,
      call,
      { path: CONNECTIONS_PATH, expectJson: true },
    );
    if (status < 200 || status > 299) throw connectionFailedError();
    if (!isRecord(body) || !Array.isArray(body.connections))
      throw accountUnavailableError();
    const scopeAccounts = readScopeAccounts(body);
    return {
      rows: body.connections.map(projectConnection),
      ...(scopeAccounts ? { scopeAccounts } : {}),
      fetchedAt: Date.now(),
      capabilities,
    };
  }

  /** One cloud read that renews the cache, unless it was dropped since. */
  async function fetchList(
    cloud: DaemonCloudEndpoint,
    credentials: CloudCredentials,
    call?: CallBounds,
  ): Promise<CachedList> {
    const generation = listGeneration;
    const list = await readList(cloud, credentials, call);
    if (generation === listGeneration)
      listCache = {
        key: credentials.cacheKey,
        expiresAt: list.fetchedAt + LIST_CACHE_TTL_MS,
        list,
      };
    return list;
  }

  /** The cached list for `key`, while it is fresh. */
  function freshCachedList(key: string): CachedList | null {
    return listCache?.key === key && listCache.expiresAt > Date.now()
      ? listCache.list
      : null;
  }

  /**
   * Single flight per account: callers share one cloud read. Only the
   * starting caller's credentials see a 401, so `mcpAccount.list`, which
   * evicts, never joins a read a status list started, which would not
   * (CAN-10372): it drops that read, so its older answer is never cached,
   * and starts its own, which later callers share.
   */
  function cachedList(
    cloud: DaemonCloudEndpoint,
    credentials: CloudCredentials,
  ): Promise<CachedList> {
    const key = credentials.cacheKey;
    if (listCache && listCache.key !== key) dropListCache();
    const fresh = freshCachedList(key);
    if (fresh) return Promise.resolve(fresh);
    if (listPending?.key === key && listPending.generation === listGeneration) {
      if (listPending.evicts || !credentials.evicts) return listPending.promise;
      dropListCache();
    }
    const promise = fetchList(cloud, credentials);
    const pending = {
      key,
      generation: listGeneration,
      evicts: credentials.evicts,
      promise,
    };
    listPending = pending;
    const settle = (): void => {
      if (listPending === pending) listPending = null;
    };
    promise.then(settle, settle);
    return promise;
  }

  const proxy = options?.proxy;
  // Unbundled callers pass no brand; the generic name keeps the copy neutral.
  const cloudDisplayName = options?.cloudDisplayName ?? 'Cloud';
  // A status list reads every account server in turn: a slow or failed
  // connection list answers not_connected at once for a while instead of
  // holding each row for the Cloud's own timeouts.
  let statusFailure: { key: string; until: number } | null = null;
  const probe: McpAccountProbePort | undefined =
    authority && cloud && proxy
      ? {
          resolve: async (
            target,
            { expectedAccountId, signal },
          ): Promise<McpAccountProbeResolution> => {
            const refused = (message: string): McpAccountProbeResolution => ({
              kind: 'refused',
              message,
            });
            const signInRefused: McpAccountProbeResolution = {
              kind: 'refused',
              message: ACCOUNT_PROBE_COPY.signIn,
              signInRequired: true,
            };
            signal?.throwIfAborted();
            const read = await authority.read();
            if (read.kind === 'unavailable')
              return refused(ACCOUNT_PROBE_COPY.custodyUnreadable);
            // D1 (q-20 2a): no custody, an expired session, a caller that
            // names no account, or another account than the caller's refuses
            // with main's sign-in copy; main never probes on its own key
            // instead. Unbound, as the mcpAccount ops refuse (CAN-9911).
            const credentials = custodyCredentials(authority, read, true);
            if (
              !credentials ||
              read.kind !== 'ok' ||
              !read.record ||
              !expectedAccountId?.trim() ||
              read.record.accountId !== expectedAccountId.trim()
            )
              return signInRefused;
            // A probe is the person's own action: it reads the connection
            // fresh, so an edit made anywhere is seen at once, and its read
            // neither uses nor renews the status list's cache. Its 401 signs
            // the daemon out, as every mcpAccount request's does.
            let list: CachedList;
            try {
              list = await readList(
                cloud,
                credentials,
                signal ? { signal } : undefined,
              );
            } catch (error) {
              signal?.throwIfAborted();
              // Custody moved during the read: D1, as if it had moved first.
              if (error instanceof CustodyChangedError) return signInRefused;
              return refused(
                error instanceof CanopyOperationError
                  ? error.message
                  : ACCOUNT_PROBE_COPY.listFailed,
              );
            }
            const connection = matchCloudAccountMcpConnection(
              list.rows,
              target,
            );
            if (!connection) return refused(ACCOUNT_PROBE_COPY.missing);
            const unusable = accountMcpConnectionUnusableReason(connection);
            if (unusable !== null) return refused(unusable);
            if (
              !storedCapabilities(read).includes(MCP_PROXY_CAPABILITY) &&
              !list.capabilities.includes(MCP_PROXY_CAPABILITY)
            )
              return refused(noProxyCopy(cloudDisplayName));
            const url = `${cloud.baseUrl}${ACCOUNT_MCP_PROXY_PATH}${encodeURIComponent(connection.routeId)}`;
            return {
              kind: 'ready',
              url,
              send: proxy.sender(url, {
                credentialGeneration: read.credentialGeneration,
                accountId: read.record.accountId,
              }),
              connectionId: connection.id,
              connectionRevision:
                computeMcpAccountConnectionRevision(connection),
              credentialGeneration: read.credentialGeneration,
            };
          },
          // Main's `accountMcpAuthState`, without the live route flag (a
          // probe's route never kept one): quiet, and never evicts.
          status: async (
            target,
            { expectedAccountId, signal },
          ): Promise<McpAccountProbeAuthStatus> => {
            let read: CustodyRead;
            try {
              read = await authority.read();
            } catch {
              return 'not_connected';
            }
            // D1: custody of another account than the caller's reads nothing.
            if (
              read.kind !== 'ok' ||
              !expectedAccountId.trim() ||
              read.record?.accountId !== expectedAccountId.trim()
            )
              return 'not_connected';
            const credentials = custodyCredentials(authority, read, false);
            if (!credentials) return 'not_connected';
            const key = credentials.cacheKey;
            // The hold only saves network reads: a list that arrived since
            // (a timed-out read lands later) answers.
            if (
              statusFailure?.key === key &&
              statusFailure.until > Date.now() &&
              !freshCachedList(key)
            )
              return 'not_connected';
            // Past the caller's deadline nothing starts; its answer is gone.
            if (signal?.aborted) return 'not_connected';
            let timer: ReturnType<typeof setTimeout> | undefined;
            let onAbort: (() => void) | undefined;
            try {
              // An abort stops this caller's wait only: the shared read runs
              // on for the callers that joined it, and records no hold.
              const list = await Promise.race([
                cachedList(cloud, credentials),
                new Promise<null>((resolve) => {
                  timer = setTimeout(
                    () => resolve(null),
                    STATUS_READ_BUDGET_MS,
                  );
                }),
                new Promise<'aborted'>((resolve) => {
                  onAbort = (): void => resolve('aborted');
                  signal?.addEventListener('abort', onAbort, { once: true });
                }),
              ]);
              if (list === 'aborted') return 'not_connected';
              if (list === null) throw new Error('Status read budget passed.');
              const connection = matchCloudAccountMcpConnection(
                list.rows,
                target,
              );
              if (connection?.status === 'REAUTH_REQUIRED') return 'error';
              return connection?.status === 'CONNECTED'
                ? 'connected'
                : 'not_connected';
            } catch {
              statusFailure = {
                key,
                until: Date.now() + STATUS_FAILURE_HOLD_MS,
              };
              return 'not_connected';
            } finally {
              clearTimeout(timer);
              if (onAbort) signal?.removeEventListener('abort', onAbort);
            }
          },
          // An expired session or a missing key holds no usable custody.
          custody: async (): Promise<McpAccountProbeCustody | undefined> => {
            try {
              const read = await authority.read();
              return read.kind === 'ok' &&
                read.record?.accountId &&
                custodyCredentials(authority, read, false)
                ? {
                    accountId: read.record.accountId,
                    credentialGeneration: read.credentialGeneration,
                  }
                : undefined;
            } catch {
              return undefined;
            }
          },
        }
      : undefined;

  const module = defineRuntimeModule({
    name: 'core.catalog.mcpAccount',
    plane: 'core',
    definitions: {
      queries: CORE_CATALOG_MCP_ACCOUNT_QUERY_DEFINITIONS,
      instructions: {
        'core.integration.mcpAccount.connect': DAEMON_CONNECT_DEF,
        'core.catalog.mcpAccount.copyDeviceServer': DAEMON_COPY_DEF,
        'core.catalog.mcpAccount.remove': DAEMON_REMOVE_DEF,
        'core.catalog.mcpAccount.disconnect': DAEMON_DISCONNECT_DEF,
        'core.catalog.mcpAccount.setEnabled':
          CORE_CATALOG_MCP_ACCOUNT_INSTRUCTION_DEFINITIONS[
            'core.catalog.mcpAccount.setEnabled'
          ],
        'core.catalog.mcpAccount.tools.set': DAEMON_TOOLS_SET_DEF,
      },
      streams: {},
    },
    // `get` revision 2 carries a PENDING row's sign-in code (CAN-9913).
    schemaRevisions: CORE_CATALOG_MCP_ACCOUNT_SCHEMA_REVISIONS,
    handlers: {
      queries: {
        'core.catalog.mcpAccount.list': async ({ full, fresh }, context) => {
          if (!authority || !cloud) throw hostUnattached();
          const credentials = await requireApiKey(authority, context.metadata);
          assertCallLive(callBounds(context));
          if (!full) {
            // The settings window's refresh reads the cloud on its own call,
            // as version 1 did, and renews the cache main's readers take.
            dropListCache();
            const { rows } = await fetchList(
              cloud,
              credentials,
              callBounds(context),
            );
            return { connections: rows.map(projectConnectionSummary) };
          }
          if (fresh) dropListCache();
          const list = await cachedList(cloud, credentials);
          return structuredClone({
            connections: list.rows,
            ...(list.scopeAccounts
              ? { scopeAccounts: list.scopeAccounts }
              : {}),
            fetchedAt: list.fetchedAt,
          });
        },
        'core.catalog.mcpAccount.get': async ({ id, revision }, context) => {
          const poll =
            revision === CORE_CATALOG_MCP_ACCOUNT_GET_SIGN_IN_REVISION;
          const { credentials, baseUrl } = await requireCloud(context, poll);
          const { status, body } = await cloudJson(
            fetcher,
            baseUrl,
            credentials,
            callBounds(context),
            {
              path: `${CONNECTIONS_PATH}/${encodeURIComponent(id)}`,
              expectJson: true,
            },
          );
          if (status === 404) throw notFoundError();
          // A poll may try a 5xx again; a definite refusal is final.
          if (poll && serverErrorStatus(status))
            throw awaitPollUnavailable(
              'core.catalog.mcpAccount.connectionFailed',
            );
          if (status < 200 || status > 299) throw connectionFailedError();
          const connection = readConnectionFromPayload(body);
          if (!poll) return connection;
          // Revision 2: only a PENDING row's sign-in refusal code passes, so
          // main's await ends at once instead of timing out (CAN-9913).
          const lastError = mcpAccountSignInError(
            connection.status,
            isRecord(body) && isRecord(body.connection)
              ? body.connection.lastError
              : undefined,
          );
          return lastError === null ? connection : { ...connection, lastError };
        },
        'core.catalog.mcpAccount.tools.listUpstream': async (
          { id },
          context,
        ) => {
          const { credentials, baseUrl } = await requireCloud(context);
          const { status, body } = await cloudJson(
            fetcher,
            baseUrl,
            credentials,
            callBounds(context),
            {
              path: `${CONNECTIONS_PATH}/${encodeURIComponent(id)}/tools`,
              expectJson: true,
            },
          );
          if (status === 404) throw notFoundError();
          if (status === 409) {
            const code = isRecord(body) ? body.code : null;
            if (code === ACCOUNT_MCP_TOOLS_REAUTH_REQUIRED)
              throw new CanopyOperationError({
                kind: 'invalid_argument',
                code: 'core.catalog.mcpAccount.reauthRequired',
                message: 'MCP connection requires reauthentication.',
                retry: { kind: 'never' },
              });
          }
          if (status < 200 || status > 299) throw connectionFailedError();
          if (!isRecord(body) || !Array.isArray(body.tools))
            throw accountUnavailableError();
          const tools: AccountMcpUpstreamTool[] = body.tools.flatMap(
            (raw: unknown) => {
              if (!isRecord(raw) || typeof raw.name !== 'string' || !raw.name)
                return [];
              return [
                {
                  name: raw.name,
                  ...(typeof raw.title === 'string'
                    ? { title: raw.title }
                    : {}),
                  ...(typeof raw.description === 'string'
                    ? { description: raw.description }
                    : {}),
                },
              ];
            },
          );
          return { tools };
        },
      },
      instructions: {
        'core.integration.mcpAccount.connect': async (params, context) => {
          if (!authority || !cloud) throw hostUnattached();
          const credentials = await requireApiKey(authority, context.metadata);
          // Bind a replay to this custody generation. Retain neither secret
          // values nor their hashes. A replay never repeats the POST.
          return connects.run(
            context,
            {
              account: credentials.cacheKey,
              request: mcpAccountConnectFingerprint(params),
              tokenEndpoint: params.oauthClient?.tokenEndpoint,
            },
            async () => {
              const { baseUrl } = await requireCloud(
                context,
                false,
                credentials,
              );
              const { _meta, ...request } = params;
              void _meta;
              const { status, body } = await cloudJson(
                fetcher,
                baseUrl,
                credentials,
                callBounds(context),
                {
                  path: CONNECTIONS_PATH,
                  method: 'POST',
                  body: JSON.stringify(request),
                  expectJson: true,
                  effect: true,
                  markDispatched: context.markDispatched,
                },
              );
              if (status < 200 || status > 299)
                throw copyStartRefusal(body, params.endpointUrl !== undefined);
              return startAnswer(body, params);
            },
          );
        },
        // CAN-10237: copies a device server to the daemon's own cloud account
        // with the consented secrets it reads from its own store; the caller
        // names the server, configuration and slots, never a value.
        'core.catalog.mcpAccount.copyDeviceServer': async (params, context) => {
          if (!readDeviceServer) throw hostUnattached();
          const { credentials, baseUrl } = await requireCloud(context);
          let server: McpServerData | null;
          try {
            server = await readDeviceServer(params.serverId);
          } catch {
            throw copyRefused(
              'failed_precondition',
              'core.catalog.mcpAccount.secretSlotRefused',
              "This server's saved settings couldn't be read. Nothing was sent.",
            );
          }
          const secrets = resolveCopySecrets(server, params);
          const { status, body } = await cloudJson(
            fetcher,
            baseUrl,
            credentials,
            callBounds(context),
            {
              path: CONNECTIONS_PATH,
              method: 'POST',
              body: JSON.stringify({
                customUrl: params.customUrl,
                ...(params.displayName === undefined
                  ? {}
                  : { displayName: params.displayName }),
                ...secrets,
                configId: params.configId,
              }),
              expectJson: true,
              effect: true,
            },
          );
          if (status < 200 || status > 299) throw copyStartRefusal(body);
          return startAnswer(
            body,
            { ...secrets, customUrl: params.customUrl },
            params.revision !== MCP_ACCOUNT_COPY_SUMMARY_REVISION,
          );
        },
        'core.catalog.mcpAccount.remove': async (
          { id, unlessConnected },
          context,
        ) => {
          const { credentials, baseUrl, capabilities } =
            await requireCloud(context);
          if (unlessConnected) {
            const { status, body: abandonBody } = await cloudJson(
              fetcher,
              baseUrl,
              credentials,
              callBounds(context),
              {
                path: `${CONNECTIONS_PATH}/${encodeURIComponent(id)}/abandon`,
                method: 'POST',
                expectJson: true,
                effect: true,
              },
            );
            if (status >= 200 && status <= 299) return { removed: true };
            const code = isRecord(abandonBody) ? abandonBody.code : null;
            // 404 not_found: already gone — treat as successful removal.
            if (status === 404 && code === 'not_found')
              return { removed: true };
            // connection_connected or unsupported-route 404: still live.
            if (code === 'connection_connected' || status === 404)
              return { removed: false };
            // 429 and other unexpected 4xx answers: a definite failure. A
            // 5xx never reaches here: after a send it is outcomeUnknown.
            throw connectionFailedError();
          }
          const editable = capabilities.includes(
            ACCOUNT_MCP_CONNECTION_EDIT_CAPABILITY,
          );
          const path = `${CONNECTIONS_PATH}/${encodeURIComponent(id)}${editable ? '?remove=1' : ''}`;
          const { status, body: removeBody } = await cloudJson(
            fetcher,
            baseUrl,
            credentials,
            callBounds(context),
            { path, method: 'DELETE', expectJson: true, effect: true },
          );
          // Only the cloud's own not_found means already gone; a gateway or
          // missing-route 404 leaves the connection live (as in process).
          if (
            status === 404 &&
            isRecord(removeBody) &&
            removeBody.code === 'not_found'
          )
            return { removed: true };
          if (status < 200 || status > 299) throw connectionFailedError();
          return { removed: editable };
        },
        'core.catalog.mcpAccount.disconnect': async ({ id }, context) => {
          const { credentials, baseUrl } = await requireCloud(context);
          const { status } = await cloudJson(
            fetcher,
            baseUrl,
            credentials,
            callBounds(context),
            {
              path: `${CONNECTIONS_PATH}/${encodeURIComponent(id)}`,
              method: 'DELETE',
              expectJson: true,
              effect: true,
            },
          );
          if (status === 404) throw notFoundError();
          if (status < 200 || status > 299) throw connectionFailedError();
          return {};
        },
        'core.catalog.mcpAccount.setEnabled': async (
          { id, enabled },
          context,
        ) => {
          const { credentials, baseUrl, capabilities } =
            await requireCloud(context);
          if (!capabilities.includes(ACCOUNT_MCP_CONNECTION_EDIT_CAPABILITY))
            throw capabilityUnavailableError();
          const { status, body } = await cloudJson(
            fetcher,
            baseUrl,
            credentials,
            callBounds(context),
            {
              path: `${CONNECTIONS_PATH}/${encodeURIComponent(id)}`,
              method: 'PATCH',
              body: JSON.stringify({ enabled }),
              expectJson: true,
              effect: true,
            },
          );
          if (status === 404) throw notFoundError();
          if (status < 200 || status > 299) throw connectionFailedError();
          try {
            const row = readConnectionFromPayload(body);
            if (row.id !== id || row.enabled !== enabled)
              throw outcomeUnknownError();
            return row;
          } catch {
            throw outcomeUnknownError();
          }
        },
        'core.catalog.mcpAccount.tools.set': async ({ id, tools }, context) => {
          const { credentials, baseUrl } = await requireCloud(context);
          const { status, body } = await cloudJson(
            fetcher,
            baseUrl,
            credentials,
            callBounds(context),
            {
              path: `${CONNECTIONS_PATH}/${encodeURIComponent(id)}/tools`,
              method: 'PATCH',
              body: JSON.stringify({ enabledTools: tools }),
              expectJson: true,
              effect: true,
            },
          );
          if (status === 404) throw notFoundError();
          if (status < 200 || status > 299) throw connectionFailedError();
          // The cloud applied the change; an acknowledgement main cannot read
          // leaves the resulting connection unknown, not the write failed.
          try {
            return readConnectionFromPayload(body);
          } catch {
            throw outcomeUnknownError();
          }
        },
      },
      streams: {},
    },
  });
  return { module, probe };
}

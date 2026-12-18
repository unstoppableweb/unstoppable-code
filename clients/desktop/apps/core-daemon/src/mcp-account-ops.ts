import {
  CanopyOperationError,
  defineRuntimeModule,
  type CanopyHandlerContext,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  CORE_CATALOG_MCP_ACCOUNT_INSTRUCTION_DEFINITIONS,
  CORE_CATALOG_MCP_ACCOUNT_QUERY_DEFINITIONS,
  CORE_CATALOG_MCP_ACCOUNT_GET_SIGN_IN_REVISION,
  CORE_CATALOG_MCP_ACCOUNT_SCHEMA_REVISIONS,
  MCP_ACCOUNT_AUTHORIZATION_URL_MAX_CHARS,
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
  isAccountMcpSignInPath,
  parseMcpExtraHeaders,
  type AccountMcpConnection,
  type AccountMcpUpstreamTool,
  type McpServerData,
} from '@canopy/protocol/mcp-servers';
import {
  applyCloudAccountHeader,
  assertExpectedCloudAccount,
  type CloudAccountAuthority,
  type DaemonCloudEndpoint,
} from '@canopy/core-runtime/node/cloud-account/daemon';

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

// The MCP account writes. A start or update with credentials a person typed,
// account-bound await and MCP reference rewriting are not core operations:
// they stay Electron main IPC paths, so no credential crosses the socket
// (CAN-3166 security fix). Copying a device server (CAN-10237) is a start
// whose secrets the daemon reads from its own MCP server store, so none
// crosses the socket either way.
const {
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
};

type McpAccountAuthority = Pick<
  CloudAccountAuthority,
  'read' | 'recordCredentialRejected'
>;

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
  };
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

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,256}$/;

/**
 * The cloud's refusal of a copy's start, by its code, as main words a start's
 * (`startAccountMcpConnection`): fixed copy, never the cloud's own text, and
 * only a header name the cloud named. An answer without a code is a plain
 * failure.
 */
function copyStartRefusal(body: unknown): CanopyOperationError {
  const nested = isRecord(body) && isRecord(body.error) ? body.error : null;
  const serverCode =
    typeof nested?.code === 'string'
      ? nested.code
      : isRecord(body) && typeof body.code === 'string'
        ? body.code
        : undefined;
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
    case 'invalid_headers': {
      const header =
        isRecord(body) &&
        typeof body.header === 'string' &&
        HEADER_NAME.test(body.header)
          ? body.header
          : null;
      return copyRefused(
        'invalid_argument',
        'core.catalog.mcpAccount.invalidHeaders',
        header === null
          ? "Your cloud account couldn't store this server's headers. Check them and try again."
          : `Your cloud account couldn't store the ${header} header. Check it and try again.`,
      );
    }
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

/**
 * A copy's acknowledgement: the connection, or the cloud's sign-in for an
 * OAuth server. The cloud already acted, so one the daemon can't read leaves
 * the result unknown, never failed.
 */
function copyStartAnswer(body: unknown): McpAccountCopyDeviceServerResult {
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
    return {
      authorizationUrl,
      ...(isAccountMcpSignInPath(body.signInPath)
        ? { signInPath: body.signInPath }
        : {}),
    };
  }
  try {
    return { connection: readConnectionFromPayload(body) };
  } catch {
    throw outcomeUnknownError();
  }
}

export function createDaemonMcpAccountOps(options?: {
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
}): RuntimeModule {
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

  async function requireCloud(
    context: CanopyHandlerContext,
    awaitPoll = false,
  ): Promise<{
    credentials: CloudCredentials;
    baseUrl: string;
    capabilities: readonly string[];
  }> {
    if (!authority || !cloud) throw hostUnattached();
    const credentials = await requireApiKey(
      authority,
      context.metadata,
      awaitPoll,
    );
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
  // (CAN-9911 S2): one entry and one in-flight read for the custody account.
  // Every mcpAccount write, and a read under another account or credential,
  // drops it; a read started before a drop is neither kept nor shared.
  let listGeneration = 0;
  let listCache: { key: string; expiresAt: number; list: CachedList } | null =
    null;
  let listPending: {
    key: string;
    generation: number;
    promise: Promise<CachedList>;
  } | null = null;
  function dropListCache(): void {
    listGeneration += 1;
    listCache = null;
    listPending = null;
  }

  /**
   * One cloud read. A shared read (`call` undefined) is bound by the cloud's
   * own timeout, not by the caller that started it, so no caller's cancel
   * fails another's; a caller's own read runs on its signal and deadline.
   */
  async function fetchList(
    cloud: DaemonCloudEndpoint,
    credentials: CloudCredentials,
    call?: CallBounds,
  ): Promise<CachedList> {
    const generation = listGeneration;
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
    const list: CachedList = {
      rows: body.connections.map(projectConnection),
      ...(scopeAccounts ? { scopeAccounts } : {}),
      fetchedAt: Date.now(),
    };
    if (generation === listGeneration)
      listCache = {
        key: credentials.cacheKey,
        expiresAt: list.fetchedAt + LIST_CACHE_TTL_MS,
        list,
      };
    return list;
  }

  /** Single flight per account: callers share one cloud read. */
  function cachedList(
    cloud: DaemonCloudEndpoint,
    credentials: CloudCredentials,
  ): Promise<CachedList> {
    const key = credentials.cacheKey;
    if (listCache && listCache.key !== key) dropListCache();
    if (listCache && listCache.expiresAt > Date.now())
      return Promise.resolve(listCache.list);
    if (listPending?.key === key && listPending.generation === listGeneration)
      return listPending.promise;
    const promise = fetchList(cloud, credentials);
    const pending = { key, generation: listGeneration, promise };
    listPending = pending;
    const settle = (): void => {
      if (listPending === pending) listPending = null;
    };
    promise.then(settle, settle);
    return promise;
  }

  return defineRuntimeModule({
    name: 'core.catalog.mcpAccount',
    plane: 'core',
    definitions: {
      queries: CORE_CATALOG_MCP_ACCOUNT_QUERY_DEFINITIONS,
      instructions: {
        'core.catalog.mcpAccount.copyDeviceServer': DAEMON_COPY_DEF,
        'core.catalog.mcpAccount.remove': DAEMON_REMOVE_DEF,
        'core.catalog.mcpAccount.disconnect': DAEMON_DISCONNECT_DEF,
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
          return copyStartAnswer(body);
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
}

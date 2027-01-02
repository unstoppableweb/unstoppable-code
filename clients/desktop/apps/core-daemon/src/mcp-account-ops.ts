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
  type McpAccountReauthReport,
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
  type McpAccountProbeCustody,
  type McpAccountProbePort,
  type McpAccountProbeResolution,
  type McpAccountStatusRead,
} from '@canopy/core-runtime/node/catalog/mcp-servers';
import {
  createMcpAccountReauthMarks,
  type McpAccountReauthMarks,
} from './mcp-account-reauth';
import {
  ACCOUNT_MCP_PROXY_PATH,
  type AccountMcpProxyTransport,
} from './mcp-account-proxy';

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

const {
  'core.integration.mcpAccount.connect': DAEMON_CONNECT_DEF,
  'core.catalog.mcpAccount.copyDeviceServer': DAEMON_COPY_DEF,
  'core.catalog.mcpAccount.remove': DAEMON_REMOVE_DEF,
  'core.catalog.mcpAccount.disconnect': DAEMON_DISCONNECT_DEF,
  'core.catalog.mcpAccount.tools.set': DAEMON_TOOLS_SET_DEF,
} = CORE_CATALOG_MCP_ACCOUNT_INSTRUCTION_DEFINITIONS;

function hostUnattached(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: 'core.catalog.mcpAccount.hostUnattached',
    message: 'Cloud account is not attached to this daemon.',
    retry: { kind: 'never' },
  });
}

function notProvisioned(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: 'core.catalog.mcpAccount.notProvisioned',
    message: 'Cloud account not provisioned on this daemon.',
    retry: { kind: 'never' },
  });
}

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

function accountMismatchError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.catalog.mcpAccount.accountMismatch',
    message:
      "The background service's cloud account is not the signed-in account.",
    retry: { kind: 'never' },
  });
}

function capabilityUnavailableError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: 'core.catalog.mcpAccount.capabilityUnavailable',
    message: 'This cloud does not offer account MCP connections.',
    retry: { kind: 'never' },
  });
}

function outcomeUnknownError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.catalog.mcpAccount.outcomeUnknown',
    message:
      'The MCP connection change may have completed. Refresh before trying again.',
    retry: { kind: 'never' },
  });
}

function serverErrorStatus(status: number): boolean {
  return status >= 500 && status <= 599;
}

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
  readonly cacheKey: string;
  readonly assertCurrent: () => Promise<void>;
  readonly rejected: () => Promise<void>;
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
  if (read.kind === 'unavailable' && awaitPoll) throw awaitPollUnavailable();
  if (read.kind !== 'ok' || !read.record?.apiKey) throw notProvisioned();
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

class CustodyChangedError extends CanopyOperationError {}

function custodyChangedError(): CustodyChangedError {
  return new CustodyChangedError({
    kind: 'invalid_argument',
    code: 'core.catalog.mcpAccount.accountUnavailable',
    message: 'Cloud account unavailable.',
    retry: { kind: 'never' },
  });
}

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

const ACCOUNT_PROBE_COPY = {
  signIn: MCP_ACCOUNT_PROBE_SIGN_IN_MESSAGE,
  custodyUnreadable: 'Cloud account unavailable. Try again in a moment.',
  missing: 'Account MCP connection missing or ambiguous.',
  listFailed: 'MCP connection request failed.',
} as const;

const MCP_PROXY_CAPABILITY = 'mcp-proxy-v1';

function noProxyCopy(cloudDisplayName: string): string {
  return `${cloudDisplayName} does not support ${MCP_PROXY_CAPABILITY}.`;
}

const SECOND_STATUS_READ_MS = 30_000;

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
  readonly expectJson?: boolean;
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
  await credentials.assertCurrent();
  assertCallLive(call);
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
  await credentials.assertCurrent().catch(afterSend);
  if (ok && expectJson && (malformed || !text.trim()))
    throw effect ? outcomeUnknownError() : connectionFailedError();
  return { status: response.status, body: parsed };
}

const MCP_CONNECTIONS_CAPABILITY = 'mcp-connections-v1';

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
    enabled,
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
    ...(enabled === undefined ? {} : { enabled }),
    ...(label ? { label } : {}),
    ...(isDefault === undefined ? {} : { isDefault }),
  };
}

const LIST_CACHE_TTL_MS = 60_000;

type CachedList = {
  readonly rows: AccountMcpConnection[];
  readonly scopeAccounts?: McpAccountListResult['scopeAccounts'];
  readonly fetchedAt: number;
  readonly capabilities: readonly string[];
};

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
  const { id, serverKey } = connection;
  const customId = serverKey.slice('custom:'.length);
  if (
    !CLOUD_UUID.test(id) ||
    (request.serverKey !== undefined
      ? serverKey !== request.serverKey
      : !serverKey.startsWith('custom:') || !CLOUD_UUID.test(customId))
  )
    throw outcomeUnknownError();
  const values = secretValues(request);
  if (
    values.has(id) ||
    values.has(serverKey) ||
    (serverKey.startsWith('custom:') && values.has(customId))
  )
    throw outcomeUnknownError();
  if (!fullRow) return mcpAccountConnectionSummary(connection);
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

function assertNoSecretEcho(
  fields: readonly string[],
  secrets: StartSecrets,
): void {
  const values = secretValues(secrets);
  if (!values.size) return;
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
  readDeviceServer?: (serverId: string) => Promise<McpServerData | null>;
  proxy?: AccountMcpProxyTransport;
  cloudDisplayName?: string;
}

export function createDaemonMcpAccountOps(
  options?: DaemonMcpAccountOptions,
): RuntimeModule {
  return createDaemonMcpAccountServices(options).module;
}

export function createDaemonMcpAccountServices(
  options?: DaemonMcpAccountOptions,
): {
  readonly module: RuntimeModule;
  readonly probe: McpAccountProbePort | undefined;
  readonly reauthMarks: McpAccountReauthMarks;
} {
  const reauthMarks = createMcpAccountReauthMarks();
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
    if (!capabilities.includes(MCP_CONNECTIONS_CAPABILITY))
      throw capabilityUnavailableError();
    return { credentials, baseUrl: cloud.baseUrl, capabilities };
  }

  let listGeneration = 0;
  let listCache: { key: string; expiresAt: number; list: CachedList } | null =
    null;
  let listPending: {
    key: string;
    generation: number;
    evicts: boolean;
    promise: Promise<CachedList>;
  } | null = null;
  function dropListCache(): void {
    listGeneration += 1;
    listCache = null;
    listPending = null;
  }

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

  function freshCachedList(key: string): CachedList | null {
    return listCache?.key === key && listCache.expiresAt > Date.now()
      ? listCache.list
      : null;
  }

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
  const cloudDisplayName = options?.cloudDisplayName ?? 'Cloud';
  const custody = async (): Promise<McpAccountProbeCustody | undefined> => {
    try {
      const read = await authority?.read();
      return authority &&
        read?.kind === 'ok' &&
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
  };

  async function observeReauth(
    accountId: string,
    connection: AccountMcpConnection,
    required: boolean,
  ): Promise<void> {
    if (!required && !reauthMarks.hasRoute(connection.routeId)) return;
    if ((await custody())?.accountId !== accountId) return;
    reauthMarks.observe(
      accountId,
      {
        serverId: connection.serverKey,
        configId: connection.configId,
        routeId: connection.routeId,
      },
      required,
    );
    if (required) dropListCache();
  }

  async function observeReauthById(
    metadata: CanopyHandlerContext['metadata'],
    credentials: CloudCredentials,
    id: string,
    required: boolean,
  ): Promise<void> {
    const accountId = metadata?.expectedCloudAccountId?.trim();
    if (!accountId || !cloud) return;
    const list = required
      ? await cachedList(cloud, credentials).catch(() => null)
      : freshCachedList(credentials.cacheKey);
    const connection = list?.rows.find((row) => row.id === id);
    if (connection) await observeReauth(accountId, connection, required);
  }

  function noteSignInAnswer(
    credentials: CloudCredentials,
    connection: AccountMcpConnection,
  ): void {
    if (connection.status === 'CONNECTED')
      reauthMarks.clearRoute(connection.routeId);
    const listed = freshCachedList(credentials.cacheKey)?.rows.find(
      (row) => row.id === connection.id,
    );
    if (
      listed
        ? listed.status !== connection.status
        : connection.status === 'CONNECTED'
    )
      dropListCache();
  }

  async function readStatus(
    boundAuthority: McpAccountAuthority,
    boundCloud: DaemonCloudEndpoint,
    expectedAccountId: string,
    fresh: boolean,
    reauth: McpAccountReauthReport | undefined,
    signal: AbortSignal | undefined,
  ): Promise<McpAccountStatusRead | 'account_changed'> {
    const accountUnknown: McpAccountStatusRead = {
      connections: [],
      authStatus: () => Promise.resolve('unknown'),
      isCurrent: () => Promise.resolve(true),
    };
    let read: CustodyRead;
    try {
      read = await boundAuthority.read();
    } catch {
      return accountUnknown;
    }
    const accountId = read.kind === 'ok' ? read.record?.accountId : undefined;
    if (read.kind !== 'ok' || !accountId) return accountUnknown;
    if (accountId !== expectedAccountId) return 'account_changed';
    const { credentialGeneration } = read;
    reauthMarks.accountChanged(accountId);
    const isCurrent = async (): Promise<boolean> => {
      const now = await boundAuthority.read().catch(() => undefined);
      return (
        now?.kind === 'ok' &&
        now.record?.accountId === accountId &&
        now.credentialGeneration === credentialGeneration
      );
    };
    const credentials = custodyCredentials(boundAuthority, read, false);
    const readRows = async (
      waitMs?: number,
    ): Promise<readonly AccountMcpConnection[] | null> => {
      if (!credentials || signal?.aborted) return null;
      let stop: (() => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const list = await Promise.race([
          cachedList(boundCloud, credentials),
          new Promise<null>((resolve) => {
            stop = (): void => resolve(null);
            signal?.addEventListener('abort', stop, { once: true });
            if (waitMs !== undefined) timer = setTimeout(stop, waitMs);
          }),
        ]);
        return list?.rows ?? null;
      } finally {
        clearTimeout(timer);
        if (stop) signal?.removeEventListener('abort', stop);
      }
    };
    if (credentials && fresh) dropListCache();
    let rows: readonly AccountMcpConnection[] | null = null;
    try {
      rows = await readRows();
    } catch (error) {
      if (error instanceof CustodyChangedError) return 'account_changed';
    }
    let secondRead: Promise<readonly AccountMcpConnection[]> | undefined;
    const readAgain = (): Promise<readonly AccountMcpConnection[]> =>
      (secondRead ??= readRows(SECOND_STATUS_READ_MS).then(
        (again) => again ?? [],
        () => [],
      ));
    const listed = rows ?? [];
    for (const row of listed)
      if (row.status === 'REAUTH_REQUIRED')
        reauthMarks.leaveToCloud(row.routeId);
    return {
      connections: listed,
      isCurrent,
      authStatus: async (target) => {
        const connection = matchCloudAccountMcpConnection(
          rows ?? (await readAgain()),
          target,
        );
        if (!connection) return 'not_connected';
        const { serverKey, configId, routeId } = connection;
        if (
          connection.status === 'REAUTH_REQUIRED' ||
          reauthMarks.isRequired(
            accountId,
            {
              serverId: target.serverId,
              configId: target.configId,
              routeId,
            },
            reauth,
          ) ||
          reauthMarks.isRequired(
            accountId,
            {
              serverId: serverKey,
              configId,
              routeId,
            },
            reauth,
          )
        )
          return 'error';
        return connection.status === 'CONNECTED'
          ? 'connected'
          : 'not_connected';
      },
    };
  }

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
            const credentials = custodyCredentials(authority, read, true);
            if (
              !credentials ||
              read.kind !== 'ok' ||
              !read.record ||
              !expectedAccountId?.trim() ||
              read.record.accountId !== expectedAccountId.trim()
            )
              return signInRefused;
            const boundAccountId = read.record.accountId;
            let list: CachedList;
            try {
              list = await readList(
                cloud,
                credentials,
                signal ? { signal } : undefined,
              );
            } catch (error) {
              signal?.throwIfAborted();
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
                observeReauth: (required) =>
                  observeReauth(boundAccountId, connection, required),
              }),
              connectionId: connection.id,
              connectionRevision:
                computeMcpAccountConnectionRevision(connection),
              credentialGeneration: read.credentialGeneration,
            };
          },
          readStatus: ({ expectedAccountId, fresh, reauth, signal }) =>
            readStatus(
              authority,
              cloud,
              expectedAccountId.trim(),
              fresh === true,
              reauth,
              signal,
            ),
          custody,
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
        'core.catalog.mcpAccount.reauth.report':
          CORE_CATALOG_MCP_ACCOUNT_INSTRUCTION_DEFINITIONS[
            'core.catalog.mcpAccount.reauth.report'
          ],
        'core.catalog.mcpAccount.tools.set': DAEMON_TOOLS_SET_DEF,
      },
      streams: {},
    },
    schemaRevisions: CORE_CATALOG_MCP_ACCOUNT_SCHEMA_REVISIONS,
    handlers: {
      queries: {
        'core.catalog.mcpAccount.list': async ({ full, fresh }, context) => {
          if (!authority || !cloud) throw hostUnattached();
          const credentials = await requireApiKey(authority, context.metadata);
          assertCallLive(callBounds(context));
          if (!full) {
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
          if (poll && serverErrorStatus(status))
            throw awaitPollUnavailable(
              'core.catalog.mcpAccount.connectionFailed',
            );
          if (status < 200 || status > 299) throw connectionFailedError();
          const connection = readConnectionFromPayload(body);
          if (!poll) return connection;
          noteSignInAnswer(credentials, connection);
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
            if (code === ACCOUNT_MCP_TOOLS_REAUTH_REQUIRED) {
              await observeReauthById(context.metadata, credentials, id, true);
              throw new CanopyOperationError({
                kind: 'invalid_argument',
                code: 'core.catalog.mcpAccount.reauthRequired',
                message: 'MCP connection requires reauthentication.',
                retry: { kind: 'never' },
              });
            }
          }
          if (status < 200 || status > 299) throw connectionFailedError();
          await observeReauthById(context.metadata, credentials, id, false);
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
            if (status === 404 && code === 'not_found')
              return { removed: true };
            if (code === 'connection_connected' || status === 404)
              return { removed: false };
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
        'core.catalog.mcpAccount.reauth.report': async (
          { replace, marks },
          context,
        ) => {
          if (!authority || !cloud) throw hostUnattached();
          await requireApiKey(authority, context.metadata);
          const accountId = context.metadata?.expectedCloudAccountId?.trim();
          if (!accountId) throw accountMismatchError();
          reauthMarks.report(accountId, { replace, marks });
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
  return { module, probe, reauthMarks };
}

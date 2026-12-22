import {
  McpServerAccountStartResultSchema,
  McpServerAccountUpdateResultSchema,
  type McpServerAccountStart,
  type McpServerAccountStartResult,
  type McpServerAccountUpdate,
  type McpServerAccountUpdateResult,
} from '@canopy/protocol/canopy-core';
import {
  ACCOUNT_MCP_CLIENT_CREDENTIALS_REQUIRED,
  ACCOUNT_MCP_SIGN_IN_UNAVAILABLE,
  ACCOUNT_MCP_CONNECTION_EDIT_CAPABILITY,
  isAccountMcpSignInPath,
  parseAccountMcpClientSetup,
  parseMcpExtraHeaders,
} from '@canopy/protocol/mcp-servers';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import type { DaemonCloudAccountServices } from '../cloud-account/daemon-services';

export interface McpManagementAccount {
  invalidate(): void;
  capabilities(context: CanopyHandlerContext): Promise<readonly string[]>;
  readonly requests: Pick<DaemonCloudAccountServices['requests'], 'request'>;
  readonly authority: Pick<DaemonCloudAccountServices['authority'], 'read'>;
  readonly mcpConnections: Pick<
    DaemonCloudAccountServices['mcpConnections'],
    'clear'
  >;
}
type Change = McpServerAccountStart | McpServerAccountUpdate['change'];
const path = '/api/v1/mcp-connections';

function unknownOutcome(): never {
  throw new CanopyOperationError({
    kind: 'unavailable',
    message: 'The connection change could not be confirmed.',
    retry: { kind: 'never' },
  });
}

export function managementRefused(
  message = 'The MCP server request could not be completed.',
): never {
  throw new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.catalog.mcpServer.managementRefused',
    message,
    retry: { kind: 'never' },
  });
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// A tenant or version header can also be part of the public host, name
// or other connection metadata. Only exempt these direct scalar fields.
const publicEchoes = new Set([
  'id',
  'serverKey',
  'configId',
  'displayName',
  'status',
  'routeId',
  'kind',
  'authMode',
  'upstreamHost',
  'label',
]);

function reflectsInput(
  raw: unknown,
  change: Change,
  connection?: unknown,
  authorizationUrl?: URL,
): boolean {
  const headers: string[] = [];
  const credentials = [
    change.bearerToken,
    'oauthClient' in change ? change.oauthClient?.clientSecret : undefined,
  ];
  // OAuth includes the public server URL in resource. A tenant can also
  // appear in the display name. Credential headers never get this exemption.
  const host = change.customUrl && URL.parse(change.customUrl)?.hostname;
  const credentialHeader =
    /key|auth|token|secret|password|credential|cookie|signature/i;
  for (const [name, value] of Object.entries(change.headers ?? {})) {
    const header = value.trim();
    if (!header) continue;
    if (credentialHeader.test(name)) {
      credentials.push(header);
      continue;
    }
    if (
      authorizationUrl &&
      (change.customUrl?.includes(header) ||
        host?.includes(header.toLowerCase()) ||
        change.displayName?.includes(header))
    )
      continue;
    headers.push(header);
  }
  // Free-form refusal text can embed even a short header. In structured
  // replies, a version header of "1" should not match every id containing 1.
  const freeText = typeof raw === 'string';
  const matches = (text: string, checkHeaders: boolean): boolean =>
    credentials.some((secret) => Boolean(secret && text.includes(secret))) ||
    (checkHeaders &&
      headers.some((header) =>
        freeText || header.length >= 8
          ? text.includes(header)
          : text === header,
      ));
  function visit(value: unknown, depth: number, checkHeaders = true): boolean {
    if (depth > 64) return true;
    if (typeof value === 'string') {
      if (matches(value, checkHeaders)) return true;
      if (!/%[a-f0-9]{2}/i.test(value)) return false;
      try {
        return matches(decodeURIComponent(value), checkHeaders);
      } catch {
        return true;
      }
    }
    if (Array.isArray(value))
      return value.some((item) => visit(item, depth + 1));
    return (
      record(value) &&
      Object.entries(value).some(
        ([key, item]) =>
          // Reply keys are fixed by the projection. Still check credentials.
          visit(key, depth + 1, false) ||
          visit(
            item,
            depth + 1,
            value !== connection || !publicEchoes.has(key),
          ),
      )
    );
  }
  if (!headers.length && !credentials.some(Boolean)) return false;
  return (
    visit(raw, 0) ||
    (authorizationUrl !== undefined &&
      visit([...authorizationUrl.searchParams.values()], 0))
  );
}

function refusal(
  raw: unknown,
  editing: boolean,
  change: Change,
): McpServerAccountUpdateResult {
  if (!record(raw) || reflectsInput(raw, change)) return managementRefused();
  const nested = record(raw.error) ? raw.error : undefined;
  const code = typeof nested?.code === 'string' ? nested.code : raw.code;
  if (code === 'invalid_headers')
    return {
      error: {
        code: 'invalid-headers',
        ...(typeof raw.header === 'string' &&
          raw.header.length > 0 &&
          raw.header.length <= 256 && { header: raw.header }),
      },
    };
  if (code === 'connection_limit_reached')
    return { error: { code: 'connection-limit-reached' } };
  if (editing && code === 'invalid_url')
    return { error: { code: 'invalid-url' } };
  if (editing) {
    const message =
      typeof raw.error === 'string'
        ? raw.error
        : (nested?.message ?? raw.message);
    if (
      typeof message !== 'string' ||
      !message.trim() ||
      message.length > 4096 ||
      reflectsInput(message, change)
    )
      return managementRefused();
    return managementRefused(message);
  }
  if (typeof code !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(code))
    return managementRefused();
  if (
    code === ACCOUNT_MCP_CLIENT_CREDENTIALS_REQUIRED ||
    code === 'registration_unavailable'
  ) {
    const clientSetup = parseAccountMcpClientSetup(raw.clientSetup);
    return {
      error: {
        code: 'oauth-client-required',
        ...(clientSetup && { clientSetup }),
      },
    };
  }
  return {
    error: {
      code: 'connect-refused',
      serverCode: code,
      ...(code === ACCOUNT_MCP_SIGN_IN_UNAVAILABLE && {
        desktopSignIn: raw.desktopSignIn === true,
      }),
    },
  };
}

export function createMcpServerAccountWrites(
  cloud: McpManagementAccount | undefined,
): {
  startAccount(
    request: McpServerAccountStart,
    context: CanopyHandlerContext,
  ): Promise<McpServerAccountStartResult>;
  updateAccount(
    request: McpServerAccountUpdate,
    context: CanopyHandlerContext,
  ): Promise<McpServerAccountUpdateResult>;
} {
  function clear(): void {
    cloud?.invalidate();
    cloud?.mcpConnections.clear();
  }
  async function send(
    change: Change,
    context: CanopyHandlerContext,
    id?: string,
  ): Promise<McpServerAccountStartResult> {
    const accountId = context.metadata?.expectedCloudAccountId;
    if (!cloud || !accountId) throw new Error('Account unavailable.');
    const current = await cloud.authority.read();
    if (
      current.kind !== 'ok' ||
      current.sessionExpired ||
      current.record?.accountId !== accountId
    )
      return { error: { code: 'account-changed' } };
    let capabilities: readonly string[];
    try {
      capabilities = await cloud.capabilities(context);
    } catch (error) {
      if (!(error instanceof CanopyOperationError)) throw error;
      if (error.payload.code === 'core.catalog.mcpAccount.accountMismatch')
        return { error: { code: 'account-changed' } };
      if (
        id !== undefined &&
        error.payload.code === 'core.catalog.mcpAccount.capabilityUnavailable'
      )
        return { error: { code: 'edit-unavailable' } };
      throw error;
    }
    const supported = capabilities.includes('mcp-connections-v1');
    if (
      id !== undefined &&
      (!supported ||
        !capabilities.includes(ACCOUNT_MCP_CONNECTION_EDIT_CAPABILITY))
    )
      return { error: { code: 'edit-unavailable' } };
    if (!supported) return managementRefused();
    const binding = {
      expectedAccountId: accountId,
      expectedCredentialGeneration: current.credentialGeneration,
      audience: {
        operation:
          id === undefined
            ? 'core.catalog.mcpServer.account.start'
            : 'core.catalog.mcpServer.account.update',
        key: context.requestId,
      },
      signal: context.signal,
      path: id === undefined ? path : path + '/' + encodeURIComponent(id),
    };
    const headers = change.headers && parseMcpExtraHeaders(change.headers);
    if (headers === null) return { error: { code: 'invalid-headers' } };
    const body = { ...change, ...(headers && { headers }) };
    context.signal.throwIfAborted();
    if (
      context.metadata?.deadlineAt &&
      Date.parse(context.metadata.deadlineAt) <= Date.now()
    )
      throw new Error('Expired.');
    clear();
    const response = await cloud.requests
      .request({
        ...binding,
        method: id === undefined ? 'POST' : 'PATCH',
        body,
      })
      .catch(unknownOutcome)
      .finally(clear);
    if (response.kind === 'refused') {
      switch (response.reason) {
        case 'account_mismatch':
        case 'stale':
        case 'session_expired':
        case 'rejected': // HTTP 401
          return { error: { code: 'account-changed' } };
        case 'audience':
        case 'path':
        case 'invalid_request':
        case 'inactive':
        case 'no_cloud':
        case 'signed_out':
        case 'unavailable':
        case 'source_failed':
          return managementRefused();
        default:
          // An unreachable, invalid or revoked reply can follow dispatch.
          return unknownOutcome();
      }
    }
    if (
      response.accountId !== accountId ||
      response.credentialGeneration !== current.credentialGeneration ||
      response.status >= 500
    )
      return unknownOutcome();
    const raw = response.body;
    if (response.status >= 400) return refusal(raw, id !== undefined, change);
    if (response.status < 200 || response.status >= 300 || !record(raw))
      return unknownOutcome();
    const authorizationUrl =
      id === undefined && typeof raw.authorizationUrl === 'string'
        ? URL.parse(raw.authorizationUrl)
        : undefined;
    if (
      authorizationUrl === null ||
      reflectsInput(raw, change, raw.connection, authorizationUrl)
    )
      return unknownOutcome();
    if (authorizationUrl) {
      const parsed = McpServerAccountStartResultSchema.safeParse({
        authorizationUrl: authorizationUrl.href,
        ...(isAccountMcpSignInPath(raw.signInPath) && {
          signInPath: raw.signInPath,
        }),
      });
      return parsed.success ? parsed.data : unknownOutcome();
    }
    if (!record(raw.connection)) return unknownOutcome();
    const parsed = McpServerAccountUpdateResultSchema.safeParse({
      connection: { ...raw.connection, lastError: undefined },
    });
    if (!parsed.success || !('connection' in parsed.data))
      return unknownOutcome();
    const { connection } = parsed.data;
    if (
      !/^[a-zA-Z0-9_-]+$/.test(connection.routeId) ||
      (id !== undefined && connection.id !== id) ||
      ('enabled' in change &&
        change.enabled !== undefined &&
        connection.enabled !== change.enabled)
    )
      return unknownOutcome();
    return { connection };
  }
  return {
    startAccount(request, context) {
      const change = { ...request };
      delete change._meta;
      return send(change, context);
    },
    async updateAccount({ id, change }, context) {
      const result = await send(change, context, id);
      if ('authorizationUrl' in result) return unknownOutcome();
      return result;
    },
  };
}

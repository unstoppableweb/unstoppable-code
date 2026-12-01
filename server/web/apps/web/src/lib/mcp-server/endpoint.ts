import { randomUUID } from 'node:crypto';
import {
  createMcpHandler,
  CLIENT_CAPABILITIES_META_KEY,
  isInputRequiredResult,
  Server,
  type CallToolResult,
  type ServerContext,
  type McpHttpHandler,
} from '@modelcontextprotocol/server';
import { ToolSchema } from '@modelcontextprotocol/core';
import { getDefaultBrand, resolveBrandById } from '@/lib/brand';
import { buildBrowserUserFeatureFlagContext } from '@/lib/feature-flags/context';
import { isMcpServerEnabledFor } from '@/lib/feature-flags/mcp-server';
import { loggerFor } from '@/lib/logger';
import {
  readBoundedRequestText,
  RequestBodyTooLargeError,
} from '@/lib/read-bounded-request-text';
import { bearerAuthThrottledResponse } from '@/lib/auth/bearer-auth-failure-limit';
import {
  resolveMcpBearer,
  touchConnectionLastUsed,
} from '@/lib/oauth-server/bearer';
import { MCP_PROTOCOL_VERSIONS } from '@/lib/oauth-server/audit-events';
import {
  CORE_ERROR_KINDS,
  type CoreErrorKind,
  type HostedMcpServer,
} from '@/lib/oauth-server/contract';
import { textContentCompatibilityEnabled } from '@/lib/oauth-server/pre-registered-clients';
import { resolveEnabledOAuthServer } from '@/lib/oauth-server/route-gate';
import { recordToolCall, toolArgumentDigest } from './audit';
import { handleConfirmedToolCall } from './confirmation/index';
import {
  evaluateOpenFeatureGates,
  registryFeatureGates,
} from './feature-gates';
import { findServerTool, gateTool } from './policy-gate';
import { listedTools } from './organization-listing';
import { buildTasksInstructions } from './tasks-instructions';
import { enforceCallRate } from './limits/connection-limits';
import { loadMcpPrincipal } from './principal';
import {
  classifyToolCall,
  isBatch,
  protocolVersionOf,
} from './request-classification';
import { MCP_TOOL_REGISTRY } from './registry';
import { routeForCall } from './remotes/hosted-routing';
import { toolError, toolErrorResult } from './tool-errors';
import type { ServerAuthorizedToolContext, ToolDefinition } from './types';
import type { ConfirmationWireResult } from './confirmation/index';

const MCP_BODY_LIMIT = 65_536;
const PROTECTED_RESOURCE_METADATA_PATH =
  '/.well-known/oauth-protected-resource/api/v1/mcp/';
const log = loggerFor('hosted-mcp-endpoint');

type EndpointOptions = {
  registry?: readonly ToolDefinition[];
  now?: () => Date;
  requestId?: () => string;
  confirmationWaitMs?: number;
};

type AuditCall = {
  context: ServerAuthorizedToolContext;
  tool: ToolDefinition;
  args: Record<string, unknown>;
  requestId: string;
  protocolVersion: ReturnType<typeof protocolVersionOf>;
  outcomeCode: CoreErrorKind | 'ok';
  durationMs: number;
};

function metadataUrl(origin: string, server: HostedMcpServer): string {
  return `${origin}${PROTECTED_RESOURCE_METADATA_PATH}${server}`;
}

function unauthorizedResponse(
  origin: string,
  server: HostedMcpServer,
  authorizationPresented: boolean,
): Response {
  const challenge = [
    ...(authorizationPresented ? ['error="invalid_token"'] : []),
    `resource_metadata="${metadataUrl(origin, server)}"`,
    'scope="account:read"',
  ].join(', ');
  return Response.json(
    { error: 'invalid_token' },
    {
      status: 401,
      headers: {
        'Cache-Control': 'no-store',
        'WWW-Authenticate': `Bearer ${challenge}`,
      },
    },
  );
}

function errorCallResult(): CallToolResult {
  return toolErrorResult(
    toolError('internal_error', 'The tool could not complete the call.'),
  );
}

function isCoreErrorKind(value: unknown): value is CoreErrorKind {
  return (
    typeof value === 'string' && CORE_ERROR_KINDS.some((kind) => kind === value)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The spec's backwards-compatible form for clients that give the model only
 * text: the summary, then the structured content as JSON. The repeat can take
 * the encoded result past the 64 KiB bound, to about twice it.
 */
function withStructuredContentText(result: CallToolResult): CallToolResult {
  if (result.structuredContent === undefined) return result;
  const json = JSON.stringify(result.structuredContent);
  const index = result.content.findIndex((block) => block.type === 'text');
  const first = result.content[index];
  if (first === undefined || first.type !== 'text') {
    return {
      ...result,
      content: [{ type: 'text', text: json }, ...result.content],
    };
  }
  const content = [...result.content];
  content[index] = { ...first, text: `${first.text}\n\n${json}` };
  return { ...result, content };
}

function isInitializeRequest(value: unknown): boolean {
  return isRecord(value) && value.method === 'initialize';
}

function auditOutcome(result: ConfirmationWireResult): CoreErrorKind | 'ok' {
  if (isInputRequiredResult(result)) return 'ok';
  if (!result.isError) return 'ok';
  const structuredContent = result.structuredContent;
  if (!isRecord(structuredContent)) return 'internal';
  return isCoreErrorKind(structuredContent.kind)
    ? structuredContent.kind
    : 'internal';
}

async function auditCallAndTouch(
  call: AuditCall,
  now: () => Date,
): Promise<void> {
  const { context } = call;
  const route = routeForCall(context);
  try {
    await recordToolCall({
      connectionId: context.connection.id,
      connectionRevision: context.connection.revision,
      userExternalId: context.user.externalId,
      clientId: context.clientId,
      toolName: call.tool.name,
      group: call.tool.group,
      access: call.tool.access,
      targets: [],
      argumentDigest: toolArgumentDigest(call.args),
      requestId: call.requestId,
      protocolVersion: call.protocolVersion,
      outcomeCode: call.outcomeCode,
      durationMs: call.durationMs,
      ...(route === undefined ? {} : { route }),
    });
  } catch {
    log.error('MCP call audit write failed', { toolName: call.tool.name });
  }
  try {
    await touchConnectionLastUsed(context.connection.id, now());
  } catch {
    log.error('MCP connection last-use update failed', {
      toolName: call.tool.name,
    });
  }
}

function buildServer(
  serverName: HostedMcpServer,
  context: ServerAuthorizedToolContext,
  registry: readonly ToolDefinition[],
  paused: boolean,
  body: unknown,
  headers: Headers,
  origin: string,
  productName: string,
  requestId: string,
  now: () => Date,
  confirmationWaitMs: number | undefined,
  instructions: string | undefined,
): Server {
  const server = new Server(
    { name: `canopy-${serverName}`, version: '1.0.0' },
    {
      capabilities: { tools: {} },
      supportedProtocolVersions: [...MCP_PROTOCOL_VERSIONS],
      ...(instructions === undefined ? {} : { instructions }),
    },
  );

  server.setRequestHandler('tools/list', async () => ({
    tools: paused
      ? []
      : (await listedTools(context)).map((tool) =>
          ToolSchema.parse({
            name: tool.name,
            title: tool.title,
            description: tool.description,
            inputSchema: tool.inputSchema,
            outputSchema: tool.outputSchema,
            annotations: tool.annotations,
            ...(tool.requiresUserInteraction === true
              ? { _meta: { 'anthropic/requiresUserInteraction': true } }
              : {}),
          }),
        ),
  }));

  server.setRequestHandler(
    'tools/call',
    async (request, extra: ServerContext) => {
      const args = request.params.arguments ?? {};
      const startedAt = now().getTime();
      const rate = await enforceCallRate(context);
      const tool = findServerTool(registry, serverName, request.params.name);
      if (tool === null) {
        if (!rate.ok) return toolErrorResult(rate.error);
        return toolErrorResult(
          toolError('not_found', 'No tool with that name is available.'),
        );
      }

      let result: ConfirmationWireResult;
      if (!rate.ok) {
        result = toolErrorResult(rate.error);
      } else if (paused) {
        result = toolErrorResult(
          toolError(
            'connection_paused',
            'Resume this connection before calling its tools.',
          ),
        );
      } else {
        const gate = gateTool(
          tool,
          context.policy,
          serverName,
          context.openFeatureGates,
        );
        if (!gate.allowed && gate.reason === 'tool_disabled') {
          result = toolErrorResult(
            toolError(
              'tool_disabled',
              'This tool is disabled for this connection.',
            ),
          );
        } else if (!gate.allowed) {
          log.error(
            'MCP call reached the tool handler without its required scope',
            {
              toolName: tool.name,
            },
          );
          result = errorCallResult();
        } else {
          try {
            const requestState = extra.mcpReq.requestState();
            if (tool.confirmation !== null || requestState !== undefined) {
              const envelope = extra.mcpReq.envelope;
              const capabilities = isRecord(envelope)
                ? envelope[CLIENT_CAPABILITIES_META_KEY]
                : undefined;
              const elicitation = isRecord(capabilities)
                ? capabilities.elicitation
                : undefined;
              const urlElicitation =
                protocolVersionOf(body, headers) === '2026-07-28' &&
                isRecord(elicitation) &&
                isRecord(elicitation.url);
              result = await handleConfirmedToolCall({
                tool,
                context,
                rawArguments: args,
                origin,
                productName,
                ...(requestState === undefined ? {} : { requestState }),
                ...(extra.mcpReq.inputResponses === undefined
                  ? {}
                  : { inputResponses: extra.mcpReq.inputResponses }),
                urlElicitation,
                ...(confirmationWaitMs === undefined
                  ? {}
                  : { waitMs: confirmationWaitMs }),
              });
            } else {
              result = await tool.handler(args, context);
            }
          } catch (error) {
            log.error('MCP tool handler failed', {
              toolName: tool.name,
              errorType: error instanceof Error ? 'Error' : typeof error,
            });
            result = errorCallResult();
          }
        }
      }

      if (!isInputRequiredResult(result)) {
        try {
          result = server.projectCallToolResult(result, tool.outputSchema);
          if (
            textContentCompatibilityEnabled(
              context.policy.textContentCompatibility,
              context.clientId,
            )
          ) {
            result = withStructuredContentText(result);
          }
        } catch {
          log.error('MCP tool result projection failed', {
            toolName: tool.name,
          });
          result = errorCallResult();
        }
      }

      await auditCallAndTouch(
        {
          context,
          tool,
          args,
          requestId,
          protocolVersion: protocolVersionOf(body, headers),
          outcomeCode: auditOutcome(result),
          durationMs: Math.max(0, now().getTime() - startedAt),
        },
        now,
      );
      return result;
    },
  );

  return server;
}

function bearerToken(authorization: string | null): string | null {
  if (authorization === null) return null;
  const match = /^Bearer ([^\s]+)$/i.exec(authorization);
  return match && match[0] === authorization ? (match[1] ?? null) : null;
}

function isResponse(value: unknown): value is Response {
  return value instanceof Response;
}

/** Authenticates and serves one stateless account or tasks MCP request. */
export async function handleMcpEndpointRequest(
  request: Request,
  server: HostedMcpServer,
  options: EndpointOptions = {},
): Promise<Response> {
  const identity = await resolveEnabledOAuthServer(request);
  if (isResponse(identity)) return identity;

  const authorization = request.headers.get('authorization');
  const authorizationPresented = authorization !== null;
  const bearer = await resolveMcpBearer({
    request,
    authorization,
    endpoint: {
      server,
      resourceUrl: identity.resources[server],
      issuerUrl: identity.issuer.issuerUrl,
      brand: identity.brand,
    },
  });
  if (!bearer.ok && bearer.reason === 'throttled')
    return bearerAuthThrottledResponse(bearer.retryAfterSeconds);
  if (!bearer.ok) {
    return unauthorizedResponse(
      identity.origin,
      server,
      authorizationPresented,
    );
  }

  const principal = await loadMcpPrincipal(bearer);
  if (principal === null) {
    return unauthorizedResponse(
      identity.origin,
      server,
      authorizationPresented,
    );
  }
  const registry = options.registry ?? MCP_TOOL_REGISTRY;
  const openFeatureGates = await evaluateOpenFeatureGates(
    principal.flagUser,
    registryFeatureGates(registry),
  );
  const context: ServerAuthorizedToolContext = {
    ...principal.context,
    origin: identity.origin,
    registry,
    openFeatureGates,
  };

  let enabled = false;
  try {
    enabled = await isMcpServerEnabledFor(
      await buildBrowserUserFeatureFlagContext(principal.flagUser),
    );
  } catch {
    enabled = false;
  }
  if (!enabled) {
    return new Response('Not found', {
      status: 404,
      headers: { 'Cache-Control': 'no-store' },
    });
  }

  let text: string;
  try {
    text = await readBoundedRequestText(request, MCP_BODY_LIMIT);
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      return new Response('Request body too large', { status: 413 });
    }
    throw error;
  }

  let parsedBody: unknown;
  let parsedJson = false;
  try {
    parsedBody = JSON.parse(text);
    parsedJson = true;
  } catch {
    // The SDK owns the JSON-RPC parse error response.
  }

  if (parsedJson && isBatch(parsedBody)) {
    return Response.json(
      {
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32600,
          message: 'Batch requests are not supported.',
        },
      },
      { status: 400 },
    );
  }

  const instructions =
    server === 'tasks' &&
    !bearer.paused &&
    parsedJson &&
    isInitializeRequest(parsedBody)
      ? buildTasksInstructions(await listedTools(context), context.policy)
      : undefined;

  const now = options.now ?? (() => new Date());
  const requestId = options.requestId?.() ?? randomUUID();
  const call = parsedJson
    ? classifyToolCall(parsedBody, request.headers)
    : null;
  if (call !== null) {
    const tool = findServerTool(registry, server, call.name);
    if (tool !== null && !bearer.paused) {
      const gate = gateTool(
        tool,
        context.policy,
        server,
        context.openFeatureGates,
      );
      if (!gate.allowed && gate.reason === 'scope_missing') {
        const startedAt = now().getTime();
        await auditCallAndTouch(
          {
            context: context,
            tool,
            args: call.args,
            requestId,
            protocolVersion: protocolVersionOf(parsedBody, request.headers),
            outcomeCode: 'permission_denied',
            durationMs: Math.max(0, now().getTime() - startedAt),
          },
          now,
        );
        return Response.json(
          { error: 'insufficient_scope' },
          {
            status: 403,
            headers: {
              'WWW-Authenticate':
                `Bearer error="insufficient_scope", scope="${gate.scope}", ` +
                `resource_metadata="${metadataUrl(identity.origin, server)}"`,
              'Cache-Control': 'no-store',
            },
          },
        );
      }
    }
  }

  const token = bearerToken(authorization);
  if (token === null) {
    return unauthorizedResponse(
      identity.origin,
      server,
      authorizationPresented,
    );
  }
  const handler: McpHttpHandler = createMcpHandler(
    () =>
      buildServer(
        server,
        context,
        registry,
        bearer.paused,
        parsedBody,
        request.headers,
        identity.origin,
        resolveBrandById(identity.brand)?.displayName ??
          getDefaultBrand().displayName,
        requestId,
        now,
        options.confirmationWaitMs,
        instructions,
      ),
    { legacy: 'stateless', maxRequestBodySize: MCP_BODY_LIMIT },
  );
  return handler.fetch(
    new Request(request.url, {
      method: 'POST',
      headers: request.headers,
      body: text,
    }),
    {
      authInfo: {
        token,
        clientId: context.clientId,
        scopes: [...context.grantedScopes],
        expiresAt: Math.floor(bearer.token.expiresAt.getTime() / 1000),
        resource: new URL(identity.resources[server]),
        resourceMetadataUrl: metadataUrl(identity.origin, server),
      },
      ...(parsedJson ? { parsedBody } : {}),
    },
  );
}

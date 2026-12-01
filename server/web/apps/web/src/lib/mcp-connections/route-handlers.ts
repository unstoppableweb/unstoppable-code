import { z } from 'zod';
import { getCurrentSessionUser } from '@/lib/session-user';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { requireBrandForRequest } from '@/lib/brand';
import { buildBrowserUserFeatureFlagContext } from '@/lib/feature-flags/context';
import { isMcpAccountConnectionsEnabledFor } from '@/lib/feature-flags/mcp-account-connections';
import { OAuthError } from '@canopy/mcp-oauth-core';
import {
  ACCOUNT_MCP_LABEL_MAX_LENGTH,
  type AccountMcpUpstreamToolsResponse,
} from '@canopy/protocol/mcp-servers';
import {
  invalidHeadersBody,
  parseExtraHeaders,
  refusedExtraHeaderName,
  type ExtraHeaders,
} from './extra-headers';
import { connectionsForClients } from './desktop-connections';
import {
  startConnection,
  listConnections,
  getConnection,
  disconnect,
  removeConnection,
  setEnabledTools,
  updateConnection,
  McpClientCredentialsRequiredError,
  McpSignInUnavailableError,
  McpConnectionError,
  McpInvalidHeadersError,
} from './service';
import { listUpstreamTools } from './tool-listing';
import { isMcpSignInAttemptId } from './completion-message';
import type { PublicConnection } from './vault';

const headersSchema = z.custom<ExtraHeaders>(
  (value) => parseExtraHeaders(value) !== null,
);
const startSchema = z
  .object({
    serverKey: z.string().min(1).max(256).optional(),
    customUrl: z.string().url().max(4096).optional(),
    endpointUrl: z.string().url().max(4096).optional(),
    configId: z
      .string()
      .regex(/^[a-zA-Z0-9._-]{1,128}$/)
      .optional(),
    bearerToken: z.string().min(1).max(16384).optional(),
    oauthClient: z
      .object({
        clientId: z.string().trim().min(1).max(4096),
        clientSecret: z.string().min(1).max(16384).optional(),
        tokenEndpoint: z.string().url().max(4096).optional(),
      })
      .strict()
      .optional(),
    returnTo: z.string().max(4096).optional(),
    /** The starting tab's id for this sign-in (REG-3030). */
    attemptId: z.string().refine(isMcpSignInAttemptId).optional(),
    displayName: z.string().trim().min(1).max(120).optional(),
    /** The account's name (CAN-6226), such as its workspace. */
    label: z
      .string()
      .trim()
      .min(1)
      .max(ACCOUNT_MCP_LABEL_MAX_LENGTH)
      .optional(),
    headers: headersSchema.optional(),
  })
  .strict()
  .refine((value): boolean => !(value.bearerToken && value.oauthClient))
  .refine((value) => Boolean(value.serverKey) !== Boolean(value.customUrl))
  .refine(
    (value) => value.displayName === undefined || Boolean(value.customUrl),
  )
  .refine((value) => value.headers === undefined || Boolean(value.customUrl), {
    path: ['headers'],
  })
  .refine(
    (value) =>
      value.endpointUrl === undefined ||
      (Boolean(value.serverKey) && !value.serverKey?.startsWith('custom:')),
  );
const toolsSchema = z
  .object({
    enabledTools: z.array(z.string().min(1).max(256)).max(1000).nullable(),
  })
  .strict();
const updateSchema = z
  .object({
    displayName: z.string().trim().min(1).max(120).optional(),
    customUrl: z.string().url().max(4096).optional(),
    headers: headersSchema.optional(),
    bearerToken: z.string().min(1).max(16384).nullable().optional(),
    enabled: z.boolean().optional(),
    label: z
      .string()
      .trim()
      .min(1)
      .max(ACCOUNT_MCP_LABEL_MAX_LENGTH)
      .nullable()
      .optional(),
    isDefault: z.literal(true).optional(),
  })
  .strict()
  .refine((value): boolean =>
    Object.values(value).some((field) => field !== undefined),
  );
export interface ConnectionRouteContext {
  params: Promise<{ id?: string }>;
}
type Action =
  | 'start'
  | 'list'
  | 'get'
  | 'update'
  | 'disconnect'
  | 'abandon'
  | 'tools'
  | 'listTools';
function json(value: unknown, status = 200): Response {
  return Response.json(value, {
    status,
    headers: { 'Cache-Control': 'no-store' },
  });
}
/** A refused body; a header problem names the refused header when known. */
function invalidBody(raw: unknown, error: z.ZodError): Response {
  return json(
    error.issues.some((issue) => issue.path[0] === 'headers')
      ? invalidHeadersBody(
          raw && typeof raw === 'object' && 'headers' in raw
            ? refusedExtraHeaderName(raw.headers)
            : undefined,
        )
      : { error: 'invalid_request' },
    400,
  );
}

export function connectionRoute(
  action: Action,
  bearer = false,
): (request: Request, context?: ConnectionRouteContext) => Promise<Response> {
  return async (
    request: Request,
    context?: ConnectionRouteContext,
  ): Promise<Response> => {
    const params = (await context?.params) ?? {};
    const auth = bearer
      ? await getCurrentCanopyApiUser(request)
      : await getCurrentSessionUser(request);
    if (!auth.ok)
      return 'response' in auth
        ? auth.response
        : json({ error: auth.error }, auth.status);
    const brand = await requireBrandForRequest(request);
    if (brand instanceof Response) return brand;
    try {
      // Cleanup remains available when dark; new work and reads require W1's gate.
      if (
        action !== 'disconnect' &&
        action !== 'abandon' &&
        !(await isMcpAccountConnectionsEnabledFor(
          await buildBrowserUserFeatureFlagContext(auth.user),
        ))
      )
        return json({ error: 'not_found' }, 404);
      if (action === 'list')
        return json({
          connections: connectionsForClients(
            await listConnections(auth.user, !bearer),
          ),
        });
      if (action === 'start') {
        const raw = await readBody(request);
        const body = startSchema.safeParse(raw);
        if (!body.success) return invalidBody(raw, body.error);
        return json(
          await startConnection({ ...body.data, user: auth.user, brand }),
        );
      }
      if (!params.id || !z.string().uuid().safeParse(params.id).success)
        return json({ error: 'not_found' }, 404);
      if (action === 'get')
        return json({ connection: await getConnection(auth.user, params.id) });
      if (action === 'update') {
        const raw = await readBody(request);
        const body = updateSchema.safeParse(raw);
        if (!body.success) return invalidBody(raw, body.error);
        const response: { connection: PublicConnection } = {
          connection: await updateConnection(auth.user, params.id, body.data),
        };
        return json(response);
      }
      if (action === 'disconnect') {
        // `?remove=1` deletes the row instead of keeping it disconnected.
        if (new URL(request.url).searchParams.get('remove') === '1')
          await removeConnection(auth.user, params.id);
        else await disconnect(auth.user, params.id);
        return json({ ok: true });
      }
      if (action === 'abandon') {
        // A failed sign-in's own cleanup removes the account it added only
        // while it never connected (`connection_connected` otherwise). Its
        // own route, so a server without it answers 404 and changes nothing.
        await removeConnection(auth.user, params.id, { unlessConnected: true });
        return json({ ok: true });
      }
      if (action === 'listTools') {
        const response: AccountMcpUpstreamToolsResponse = {
          tools: await listUpstreamTools(auth.user, params.id),
        };
        return json(response);
      }
      const body = toolsSchema.safeParse(await readBody(request));
      if (!body.success) return json({ error: 'invalid_request' }, 400);
      return json({
        connection: await setEnabledTools(
          auth.user,
          params.id,
          body.data.enabledTools,
        ),
      });
    } catch (error) {
      if (error instanceof McpInvalidHeadersError)
        return json(invalidHeadersBody(error.header), 400);
      if (error instanceof McpClientCredentialsRequiredError)
        return json(
          {
            error: error.code,
            code: error.code,
            clientSetup: error.clientSetup,
          },
          error.status,
        );
      if (error instanceof McpSignInUnavailableError)
        return json(
          {
            error: error.code,
            code: error.code,
            desktopSignIn: error.desktopSignIn,
          },
          error.status,
        );
      if (error instanceof McpConnectionError)
        return json({ error: error.code, code: error.code }, error.status);
      if (error instanceof OAuthError)
        return json(
          { error: error.code, code: error.code },
          error.code === 'transient' ? 503 : 400,
        );
      // Do not let the generic route logger serialize arbitrary upstream errors.
      return json({ error: 'connection_failed' }, 500);
    }
  };
}
async function readBody(request: Request): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 256 * 1024) {
      await reader.cancel();
      throw new McpConnectionError('request_too_large', 413);
    }
    chunks.push(value);
  }
  try {
    const payload: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return payload;
  } catch {
    return null;
  }
}

import 'server-only';
import { z, type ZodType } from 'zod';
import {
  CORE_INTEGRATION_ORGANIZATION_CONNECTION_INSTRUCTION_DEFINITIONS,
  ORGANIZATION_CONNECTION_PROJECTS_CODES,
  SharedConnectionUsageListParamsSchema,
} from '@canopy/protocol/canopy-core';
import { requireBrandForRequest } from '@/lib/brand';
import { loggerFor } from '@/lib/logger';
import { McpConnectionError } from '@/lib/mcp-connections/service';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { parseJsonBody } from '@/lib/teams/route-support';
import {
  withIdempotency,
  withTransactionalIdempotency,
} from '@/lib/web-core/idempotency';
import { webCorePrincipalId } from '@/lib/web-core/identity';
import { WebCoreError } from '@/lib/web-core/operations';
import {
  OrganizationConnectionError,
  connectOrganizationConnection,
  disconnectOrganizationConnection,
  listOrganizationConnectionTools,
  listOrganizationConnections,
  listSharedConnectionUses,
  reconnectOrganizationConnection,
  applyOrganizationConnectionProjects,
  assertOrganizationAdmin,
  removeOrganizationConnection,
} from './organization-connections';

const log = loggerFor('shared-connections/routes');
const NO_STORE = { 'cache-control': 'private, no-store' };
const MAX_BODY_BYTES = 16 * 1024;
const MAX_PROJECTS_BODY_BYTES = 256 * 1024;
const MANAGE = CORE_INTEGRATION_ORGANIZATION_CONNECTION_INSTRUCTION_DEFINITIONS;

const CODE: Record<
  Exclude<OrganizationConnectionError['code'], 'permissionDenied'>,
  (typeof ORGANIZATION_CONNECTION_PROJECTS_CODES)[number]
> = {
  notFound: 'core.integration.sharedConnection.notFound',
  serverUnavailable: 'core.integration.sharedConnection.serverUnavailable',
  changed: 'core.integration.sharedConnection.changed',
};

function errorBody(status: number, error: string, code?: string): Response {
  return Response.json(code === undefined ? { error } : { error, code }, {
    status,
    headers: NO_STORE,
  });
}

function refusal(error: unknown): Response {
  if (error instanceof OrganizationConnectionError)
    return error.code === 'permissionDenied'
      ? errorBody(403, error.message)
      : errorBody(
          error.code === 'notFound' ? 404 : 409,
          error.message,
          CODE[error.code],
        );
  if (error instanceof McpConnectionError)
    return errorBody(error.status === 404 ? 404 : 400, error.code, error.code);
  if (error instanceof WebCoreError) {
    if (error.payload.kind === 'invalid_argument')
      return errorBody(400, error.payload.message);
    if (error.payload.kind === 'failed_precondition')
      return errorBody(409, error.payload.message, error.payload.code);
    return errorBody(503, error.payload.message);
  }
  log.error('Organization connections request failed', {
    errorName: error instanceof Error ? error.name : typeof error,
  });
  return errorBody(500, 'Organization connections request failed');
}

const KeySchema = z.string().min(1).max(512);
const ConnectSchema = z.strictObject({
  serverKey: z.string().min(1).max(512),
  label: z.string().trim().min(1).max(80).optional(),
  returnTo: z.string().min(1).max(2048).optional(),
  projectId: z.string().min(1).max(128).optional(),
  idempotencyKey: KeySchema,
});
const ReconnectSchema = z.strictObject({
  returnTo: z.string().min(1).max(2048).optional(),
  idempotencyKey: KeySchema,
});
const KeyedSchema = z.strictObject({ idempotencyKey: KeySchema });
const ProjectsSchema = z.strictObject({
  everyProject: z.boolean(),
  expectedEveryProject: z.boolean(),
  changes: z
    .array(
      z.strictObject({
        projectId: z.string().min(1).max(128),
        use: z.boolean(),
        using: z.boolean(),
      }),
    )
    .max(2048),
  idempotencyKey: KeySchema,
});

type Caller =
  | {
      readonly ok: true;
      readonly user: { readonly id: number };
      readonly principalId: string;
    }
  | { readonly ok: false; readonly response: Response };

async function caller(request: Request): Promise<Caller> {
  const auth = await getCurrentSessionUser(request);
  if (!auth.ok) return { ok: false, response: auth.response };
  const principalId = webCorePrincipalId(auth.user);
  if (principalId === null)
    return { ok: false, response: jsonError(403, 'Forbidden') };
  return { ok: true, user: auth.user, principalId };
}

async function body<Schema extends ZodType>(
  request: Request,
  schema: Schema,
  maxBytes = MAX_BODY_BYTES,
): Promise<{ data: z.output<Schema> } | { response: Response }> {
  const parsed = await parseJsonBody(request, { maxBytes });
  if (!parsed.ok) return { response: parsed.response };
  const checked = schema.safeParse(parsed.body);
  return checked.success
    ? { data: checked.data }
    : { response: jsonError(400, 'Invalid request') };
}

export async function handleOrganizationConnections(
  request: Request,
  organizationId: string,
): Promise<Response> {
  const who = await caller(request);
  if (!who.ok) return who.response;
  const brand = await requireBrandForRequest(request);
  if (brand instanceof Response) return brand;
  try {
    if (request.method !== 'POST')
      return Response.json(
        await listOrganizationConnections(
          who.user.id,
          organizationId,
          undefined,
          brand.id,
        ),
        { headers: NO_STORE },
      );
    const parsed = await body(request, ConnectSchema);
    if ('response' in parsed) return parsed.response;
    const { idempotencyKey, ...input } = parsed.data;
    const name = 'core.integration.sharedConnection.connect';
    return Response.json(
      await withIdempotency(
        { principalId: who.principalId },
        { name, result: MANAGE[name].result },
        idempotencyKey,
        { organizationId, ...input },
        () =>
          connectOrganizationConnection({
            user: { id: who.user.id },
            brand: { id: brand.id, displayName: brand.displayName },
            organizationId,
            ...input,
          }),
      ),
      { headers: NO_STORE },
    );
  } catch (error) {
    return refusal(error);
  }
}

export async function handleOrganizationConnection(
  request: Request,
  organizationId: string,
  connectionId: string,
  action: 'remove' | 'reconnect' | 'disconnect',
): Promise<Response> {
  const who = await caller(request);
  if (!who.ok) return who.response;
  try {
    if (action === 'reconnect') {
      const brand = await requireBrandForRequest(request);
      if (brand instanceof Response) return brand;
      const parsed = await body(request, ReconnectSchema);
      if ('response' in parsed) return parsed.response;
      const { idempotencyKey, ...input } = parsed.data;
      const name = 'core.integration.sharedConnection.reconnect';
      return Response.json(
        await withIdempotency(
          { principalId: who.principalId },
          { name, result: MANAGE[name].result },
          idempotencyKey,
          { organizationId, connectionId, ...input },
          () =>
            reconnectOrganizationConnection({
              user: { id: who.user.id },
              brand: { id: brand.id, displayName: brand.displayName },
              organizationId,
              connectionId,
              ...input,
            }),
        ),
        { headers: NO_STORE },
      );
    }
    const parsed = await body(request, KeyedSchema);
    if ('response' in parsed) return parsed.response;
    const params = { organizationId, connectionId };
    if (action === 'disconnect') {
      const name = 'core.integration.sharedConnection.disconnect';
      return Response.json(
        await withIdempotency(
          { principalId: who.principalId },
          { name, result: MANAGE[name].result },
          parsed.data.idempotencyKey,
          params,
          async () => ({
            connection: await disconnectOrganizationConnection(
              who.user.id,
              organizationId,
              connectionId,
            ),
          }),
        ),
        { headers: NO_STORE },
      );
    }
    const name = 'core.integration.sharedConnection.remove';
    return Response.json(
      await withIdempotency(
        { principalId: who.principalId },
        { name, result: MANAGE[name].result },
        parsed.data.idempotencyKey,
        params,
        () =>
          removeOrganizationConnection(
            who.user.id,
            organizationId,
            connectionId,
          ),
      ),
      { headers: NO_STORE },
    );
  } catch (error) {
    return refusal(error);
  }
}

export async function handleOrganizationConnectionProjects(
  request: Request,
  organizationId: string,
  connectionId: string,
): Promise<Response> {
  const who = await caller(request);
  if (!who.ok) return who.response;
  try {
    const parsed = await body(request, ProjectsSchema, MAX_PROJECTS_BODY_BYTES);
    if ('response' in parsed) return parsed.response;
    const { idempotencyKey, ...input } = parsed.data;
    const name = 'core.integration.sharedConnection.projects.update';
    await assertOrganizationAdmin(who.user.id, organizationId);
    const saved = await withTransactionalIdempotency(
      { principalId: who.principalId },
      { name, result: MANAGE[name].result },
      idempotencyKey,
      { organizationId, connectionId, ...input },
      async (tx) => ({
        connection: await applyOrganizationConnectionProjects(
          tx,
          who.user.id,
          organizationId,
          connectionId,
          input,
        ),
      }),
    );
    await assertOrganizationAdmin(who.user.id, organizationId);
    return Response.json(saved, { headers: NO_STORE });
  } catch (error) {
    return refusal(error);
  }
}

export async function handleOrganizationConnectionTools(
  request: Request,
  organizationId: string,
  connectionId: string,
): Promise<Response> {
  const who = await caller(request);
  if (!who.ok) return who.response;
  try {
    return Response.json(
      await listOrganizationConnectionTools(
        who.user.id,
        organizationId,
        connectionId,
        new URL(request.url).searchParams.get('projectId') ?? undefined,
      ),
      { headers: NO_STORE },
    );
  } catch (error) {
    return refusal(error);
  }
}

export async function handleOrganizationConnectionUsage(
  request: Request,
  organizationId: string,
): Promise<Response> {
  const who = await caller(request);
  if (!who.ok) return who.response;
  const query = new URL(request.url).searchParams;
  const optional = (name: string): Record<string, string> => {
    const value = query.get(name);
    return value === null ? {} : { [name]: value };
  };
  const limit = query.get('limit');
  const parsed = SharedConnectionUsageListParamsSchema.safeParse({
    organizationId,
    ...optional('connectionId'),
    ...optional('projectId'),
    ...optional('personId'),
    ...optional('cursor'),
    ...(limit === null ? {} : { limit: Number(limit) }),
  });
  if (!parsed.success) return jsonError(400, 'Invalid request');
  try {
    return Response.json(
      await listSharedConnectionUses(who.user.id, parsed.data),
      { headers: NO_STORE },
    );
  } catch (error) {
    return refusal(error);
  }
}

// ---------------------------------------------------------------------------
// Organization transcripts compatibility and download routes under
// `/api/v1/settings/organization/[orgId]/transcripts/` (docs/organization-transcripts.md).
//
// The browser doesn't reach the web core connection from Settings yet
// (CAN-4094), so the pages read and write here, over the same service and
// keyed idempotency as the `core.organizationTranscripts.*` operations.
// Downloads are plain authenticated GETs that stream; they never redirect to
// a signed URL. Route files stay thin over these handlers.
// ---------------------------------------------------------------------------

import 'server-only';
import type { Readable } from 'node:stream';
import { z } from 'zod';
import {
  ORG_TRANSCRIPT_ERROR_CODES,
  OrgTranscriptDownloadFormatSchema,
  OrgTranscriptExportRequestParamsSchema,
  OrgTranscriptExportsListParamsSchema,
  OrgTranscriptSessionsListParamsSchema,
} from '@canopy/protocol/canopy-core';
import { allowedClientOrigins } from '@/lib/backend-api/config';
import { loggerFor } from '@/lib/logger';
import { getRequestOriginFromHeaders } from '@/lib/request-origin';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { getCurrentSessionUser, jsonError } from '@/lib/session-user';
import { parseJsonBody } from '@/lib/teams/route-support';
import { TeamServiceError } from '@/lib/teams/team-service';
import { WebCoreError } from '@/lib/web-core/operations';
import { webCorePrincipalId } from '@/lib/web-core/identity';
import { listOrgTranscriptAccessEvents } from './access-log';
import {
  authorizeOrgTranscriptAccess,
  type OrgTranscriptAccess,
} from './authz';
import { OrgTranscriptError } from './errors';
import { openOrgTranscriptExportDownload } from './export-download';
import { selectionFilters } from './export-filters';
import {
  createOrgTranscriptExport,
  deleteOrgTranscriptExport,
  estimateOrgTranscriptExport,
  listOrgTranscriptExports,
} from './export-service';
import { renderOrgTranscriptSessionDownload } from './session-download';
import { listOrgTranscriptSessions } from './session-query';
import { getOrgTranscriptSession } from './session-read';

const log = loggerFor('org-transcripts-routes');
const NO_STORE = { 'cache-control': 'private, no-store' };
const MAX_BODY_BYTES = 16 * 1024;

function errorBody(
  status: number,
  error: string,
  extra: { code?: string; details?: Record<string, number> } = {},
  headers: Record<string, string> = {},
): Response {
  return Response.json(
    { error, ...extra },
    { status, headers: { ...NO_STORE, ...headers } },
  );
}

/** Maps service refusals to the settings error contract. Never renders server text in the UI. */
export function orgTranscriptRefusal(error: unknown): Response {
  if (error instanceof TeamServiceError) {
    return error.status === 403
      ? errorBody(403, 'Forbidden')
      : errorBody(404, 'Not found');
  }
  if (error instanceof OrgTranscriptError) {
    switch (error.kind) {
      case 'invalid':
        return errorBody(400, error.message);
      case 'not_found':
        return errorBody(404, 'Not found');
      case 'gone':
        return errorBody(410, 'Export is no longer available');
      case 'too_large':
        return errorBody(422, 'Too large', {
          code: ORG_TRANSCRIPT_ERROR_CODES.tooLarge,
          details: {
            ...(error.details.sessionCount === undefined
              ? {}
              : { sessionCount: error.details.sessionCount }),
            ...(error.details.sessionLimit === undefined
              ? {}
              : { sessionLimit: error.details.sessionLimit }),
          },
        });
      case 'active_export_exists':
        return errorBody(409, 'An export is already preparing', {
          code: ORG_TRANSCRIPT_ERROR_CODES.activeExportExists,
        });
      case 'rate_limited':
        return errorBody(429, 'Too many export requests', {
          code: ORG_TRANSCRIPT_ERROR_CODES.rateLimited,
        });
      case 'not_deletable':
        return errorBody(409, 'A preparing export cannot be deleted', {
          code: ORG_TRANSCRIPT_ERROR_CODES.notDeletable,
        });
      case 'storage_unavailable':
        return errorBody(503, 'Stored transcripts are unavailable', {
          code: ORG_TRANSCRIPT_ERROR_CODES.storageUnavailable,
        });
      case 'capability_unavailable':
        return errorBody(503, 'Exports are unavailable', {
          code: 'capability_unavailable',
        });
      case 'busy':
        return errorBody(
          429,
          'Too many downloads in progress',
          {},
          { 'retry-after': String(error.details.retryAfterSeconds ?? 5) },
        );
    }
  }
  // The keyed store's refusals: a key reused with other params, or an
  // outcome it couldn't store (the same key may run again).
  if (error instanceof WebCoreError) {
    return error.payload.kind === 'invalid_argument'
      ? errorBody(400, error.payload.message)
      : errorBody(503, error.payload.message);
  }
  log.error('Organization transcripts request failed', {
    errorName: error instanceof Error ? error.name : typeof error,
  });
  return errorBody(500, 'Request failed');
}

/** Refuses a request another site initiated, so a link elsewhere can't forge access events. */
function crossSiteRefusal(request: Request): Response | null {
  if (request.headers.get('sec-fetch-site') === 'cross-site') {
    return errorBody(403, 'Invalid request origin');
  }
  return null;
}

/** Write routes: the origin check the organization settings write routes use. */
function originRefusal(request: Request): Response | null {
  const origin = request.headers.get('origin');
  const trusted =
    origin !== null &&
    (origin === getRequestOriginFromHeaders(request).origin ||
      allowedClientOrigins().includes(origin));
  if (
    !trusted &&
    (origin !== null || request.headers.get('sec-fetch-site') === 'cross-site')
  ) {
    return errorBody(403, 'Invalid request origin');
  }
  return null;
}

interface AuthorizedRequest {
  access: OrgTranscriptAccess;
  principalId: string;
}

async function authorize(
  request: Request,
  orgId: string,
  options: { allowDesktopKey?: boolean } = {},
): Promise<AuthorizedRequest | Response> {
  let user: {
    id: number;
    externalId: string;
    isAnonymous: boolean;
    isServiceAccount?: boolean;
  };
  if (
    options.allowDesktopKey === true &&
    request.headers.get('authorization') !== null
  ) {
    // Desktop main downloads with the signed-in account's desktop key; no
    // other key kind (and never an agent session) reaches these routes.
    const auth = await getCurrentCanopyApiUser(request);
    if (!auth.ok) return jsonError(auth.status, auth.error);
    if (auth.user.apiKeySource !== 'OAUTH_DESKTOP') {
      return jsonError(403, 'Forbidden');
    }
    user = auth.user;
  } else {
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) return auth.response;
    user = auth.user;
  }
  const principalId = webCorePrincipalId(user);
  if (principalId === null) return jsonError(403, 'Forbidden');
  try {
    return {
      access: await authorizeOrgTranscriptAccess(user.id, orgId),
      principalId,
    };
  } catch (error) {
    return orgTranscriptRefusal(error);
  }
}

function queryObject(request: Request): Record<string, string> {
  return Object.fromEntries(new URL(request.url).searchParams.entries());
}

function numberOrUndefined(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  return Number(value);
}

function filterParams(orgId: string, query: Record<string, string>) {
  return {
    organizationId: orgId,
    from: query.from,
    to: query.to,
    ...(query.memberUserId ? { memberUserId: query.memberUserId } : {}),
    ...(query.projectId ? { projectId: query.projectId } : {}),
    ...(query.model ? { model: query.model } : {}),
  };
}

/** GET `.../transcripts/sessions` */
export async function handleOrgTranscriptSessions(
  request: Request,
  orgId: string,
): Promise<Response> {
  const authorized = await authorize(request, orgId);
  if (authorized instanceof Response) return authorized;
  const query = queryObject(request);
  const limit = numberOrUndefined(query.limit);
  const parsed = OrgTranscriptSessionsListParamsSchema.safeParse({
    ...filterParams(orgId, query),
    ...(query.cursor ? { cursor: query.cursor } : {}),
    ...(limit === undefined ? {} : { limit }),
    ...(query.includeFilterOptions === 'true'
      ? { includeFilterOptions: true }
      : {}),
  });
  if (!parsed.success) return errorBody(400, 'Invalid sessions request');
  try {
    const params = parsed.data;
    return Response.json(
      await listOrgTranscriptSessions(authorized.access, {
        filters: selectionFilters(params),
        ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
        ...(params.limit === undefined ? {} : { limit: params.limit }),
        ...(params.includeFilterOptions === undefined
          ? {}
          : { includeFilterOptions: params.includeFilterOptions }),
      }),
      { headers: NO_STORE },
    );
  } catch (error) {
    return orgTranscriptRefusal(error);
  }
}

/** GET `.../transcripts/sessions/[sessionId]` */
export async function handleOrgTranscriptSession(
  request: Request,
  orgId: string,
  sessionId: string,
): Promise<Response> {
  // The first page records SESSION_VIEWED, so it gets the download routes' check.
  const crossSite = crossSiteRefusal(request);
  if (crossSite !== null) return crossSite;
  const authorized = await authorize(request, orgId);
  if (authorized instanceof Response) return authorized;
  const turnsCursor = new URL(request.url).searchParams.get('turnsCursor');
  try {
    return Response.json(
      await getOrgTranscriptSession(
        authorized.access,
        sessionId,
        turnsCursor ?? undefined,
      ),
      { headers: NO_STORE },
    );
  } catch (error) {
    return orgTranscriptRefusal(error);
  }
}

/** GET `.../transcripts/sessions/[sessionId]/download?format=md|jsonl` */
export async function handleOrgTranscriptSessionDownload(
  request: Request,
  orgId: string,
  sessionId: string,
): Promise<Response> {
  const crossSite = crossSiteRefusal(request);
  if (crossSite !== null) return crossSite;
  const format = OrgTranscriptDownloadFormatSchema.safeParse(
    new URL(request.url).searchParams.get('format') ?? 'md',
  );
  if (!format.success) return errorBody(400, 'Invalid format');
  const authorized = await authorize(request, orgId, {
    allowDesktopKey: true,
  });
  if (authorized instanceof Response) return authorized;
  try {
    const rendered = await renderOrgTranscriptSessionDownload(
      authorized.access,
      sessionId,
      format.data,
    );
    return new Response(rendered.body, {
      status: 200,
      headers: downloadHeaders(rendered.contentType, rendered.filename, {
        'content-length': String(Buffer.byteLength(rendered.body)),
      }),
    });
  } catch (error) {
    return orgTranscriptRefusal(error);
  }
}

function downloadHeaders(
  contentType: string,
  filename: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    'content-type': contentType,
    'content-disposition': `attachment; filename="${filename}"`,
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
    'accept-ranges': 'none',
    ...extra,
  };
}

/** GET (list) and POST (create) `.../transcripts/exports` */
export async function handleOrgTranscriptExports(
  request: Request,
  orgId: string,
): Promise<Response> {
  if (request.method === 'POST') {
    const origin = originRefusal(request);
    if (origin !== null) return origin;
  }
  const authorized = await authorize(request, orgId);
  if (authorized instanceof Response) return authorized;
  try {
    if (request.method !== 'POST') {
      const query = queryObject(request);
      const limit = numberOrUndefined(query.limit);
      const parsed = OrgTranscriptExportsListParamsSchema.safeParse({
        organizationId: orgId,
        ...(query.cursor ? { cursor: query.cursor } : {}),
        ...(limit === undefined ? {} : { limit }),
      });
      if (!parsed.success) return errorBody(400, 'Invalid exports request');
      return Response.json(
        await listOrgTranscriptExports(authorized.access, parsed.data),
        { headers: NO_STORE },
      );
    }
    const body = await parseJsonBody(request, { maxBytes: MAX_BODY_BYTES });
    if (!body.ok) return body.response;
    const parsed = OrgTranscriptExportRequestParamsSchema.omit({
      organizationId: true,
    })
      .extend({ idempotencyKey: z.string().min(1).max(512) })
      .safeParse(body.body);
    if (!parsed.success) return errorBody(400, 'Invalid export request');
    const { idempotencyKey, ...input } = parsed.data;
    return Response.json(
      await createOrgTranscriptExport(
        authorized.access,
        { organizationId: orgId, ...input },
        { principalId: authorized.principalId, idempotencyKey },
      ),
      { status: 201, headers: NO_STORE },
    );
  } catch (error) {
    return orgTranscriptRefusal(error);
  }
}

/** GET `.../transcripts/exports/estimate` */
export async function handleOrgTranscriptExportEstimate(
  request: Request,
  orgId: string,
): Promise<Response> {
  const authorized = await authorize(request, orgId);
  if (authorized instanceof Response) return authorized;
  const query = queryObject(request);
  const parsed = OrgTranscriptExportRequestParamsSchema.safeParse({
    ...filterParams(orgId, query),
    includePlans: query.includePlans === 'true',
    includeSummaries: query.includeSummaries === 'true',
  });
  if (!parsed.success) return errorBody(400, 'Invalid estimate request');
  try {
    return Response.json(
      await estimateOrgTranscriptExport(authorized.access, parsed.data),
      { headers: NO_STORE },
    );
  } catch (error) {
    return orgTranscriptRefusal(error);
  }
}

/** DELETE `.../transcripts/exports/[exportId]` */
export async function handleOrgTranscriptExportDelete(
  request: Request,
  orgId: string,
  exportId: string,
): Promise<Response> {
  const origin = originRefusal(request);
  if (origin !== null) return origin;
  const authorized = await authorize(request, orgId);
  if (authorized instanceof Response) return authorized;
  const body = await parseJsonBody(request, { maxBytes: MAX_BODY_BYTES });
  if (!body.ok) return body.response;
  const parsed = z
    .strictObject({ idempotencyKey: z.string().min(1).max(512) })
    .safeParse(body.body);
  if (!parsed.success) return errorBody(400, 'Invalid delete request');
  try {
    return Response.json(
      await deleteOrgTranscriptExport(authorized.access, exportId, {
        principalId: authorized.principalId,
        idempotencyKey: parsed.data.idempotencyKey,
      }),
      { headers: NO_STORE },
    );
  } catch (error) {
    return orgTranscriptRefusal(error);
  }
}

/** GET `.../transcripts/exports/[exportId]/download` */
export async function handleOrgTranscriptExportDownload(
  request: Request,
  orgId: string,
  exportId: string,
): Promise<Response> {
  const crossSite = crossSiteRefusal(request);
  if (crossSite !== null) return crossSite;
  const authorized = await authorize(request, orgId, {
    allowDesktopKey: true,
  });
  if (authorized instanceof Response) return authorized;
  try {
    const opened = await openOrgTranscriptExportDownload(
      authorized.access,
      exportId,
    );
    request.signal.addEventListener('abort', () => opened.close(), {
      once: true,
    });
    return new Response(toWebStream(opened.stream, opened.close), {
      status: 200,
      headers: downloadHeaders('application/zip', opened.filename, {
        'content-length': String(opened.sizeBytes),
      }),
    });
  } catch (error) {
    return orgTranscriptRefusal(error);
  }
}

/** Pull-based, so the storage read only advances as the client reads. */
function toWebStream(
  stream: Readable,
  onCancel: () => void,
): ReadableStream<Uint8Array> {
  const iterator = stream[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done === true) {
          controller.close();
          return;
        }
        const value: unknown = next.value;
        controller.enqueue(
          value instanceof Uint8Array ? value : Buffer.from(String(value)),
        );
      } catch (error) {
        // A failed tag or an object deleted mid-stream: the client sees a
        // short body against content-length.
        onCancel();
        controller.error(error);
      }
    },
    cancel() {
      onCancel();
    },
  });
}

/** GET `.../transcripts/access-events` */
export async function handleOrgTranscriptAccessEvents(
  request: Request,
  orgId: string,
): Promise<Response> {
  const authorized = await authorize(request, orgId);
  if (authorized instanceof Response) return authorized;
  const query = queryObject(request);
  const limit = numberOrUndefined(query.limit);
  const parsed = OrgTranscriptExportsListParamsSchema.safeParse({
    organizationId: orgId,
    ...(query.cursor ? { cursor: query.cursor } : {}),
    ...(limit === undefined ? {} : { limit }),
  });
  if (!parsed.success) return errorBody(400, 'Invalid access history request');
  try {
    return Response.json(
      await listOrgTranscriptAccessEvents(authorized.access, parsed.data),
      { headers: NO_STORE },
    );
  } catch (error) {
    return orgTranscriptRefusal(error);
  }
}

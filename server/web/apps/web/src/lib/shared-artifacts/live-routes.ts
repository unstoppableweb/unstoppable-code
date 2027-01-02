import 'server-only';
import { z } from 'zod';
import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';
import { LIVE_ARTIFACT_ERROR_CODES } from '@canopy/protocol/canopy-core';
import {
  LiveArtifactAccessCheckRequestSchema,
  LiveArtifactPresenceRequestSchema,
} from '@canopy/protocol/live-artifacts';
import { safeErrorMeta } from '@canopy/backend-logging';
import { getBearerToken } from '@/lib/api-keys';
import { resolveTrustedClientIp } from '@/lib/client-ip';
import { isLiveArtifactsEnabledForUserId } from '@/lib/feature-flags/live-artifacts';
import { loggerFor } from '@/lib/logger';
import { getCurrentSessionUser } from '@/lib/session-user';
import { WEB_CORE_ERROR_STATUS } from '@/lib/web-core/error-status';
import { mapSharedArtifactError } from '@/lib/web-core/shared-artifacts';
import { WebCoreError } from '@/lib/web-core/operations';
import {
  authorizeLiveArtifactViewerCode,
  checkLiveArtifactAccess,
  countLiveArtifactView,
  mintLiveArtifactViewerCode,
  recordLiveArtifactPresence,
} from './live';
import { liveArtifactServingConfig } from './live-config';
import { isLiveArtifactGatewayBearer } from './live-gateway';
import {
  liveArtifactViewerCodeArtifactLimiter,
  liveArtifactViewerCodeIpLimiter,
  liveArtifactViewerCodeUserLimiter,
} from './rate-limit';
import { resolveSharedArtifactReadViewer } from './reads';
import { isSameOriginBrowserWrite, readCappedText } from './routes';

const logger = loggerFor('live-artifact-routes');

const JSON_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'x-robots-tag': 'noindex',
};

function json(
  status: number,
  body: unknown,
  extra: Record<string, string> = {},
): Response {
  return Response.json(body, {
    status,
    headers: { ...JSON_HEADERS, ...extra },
  });
}

function failure(
  payload: CanopyErrorPayload,
  extra: Record<string, string> = {},
): Response {
  return json(WEB_CORE_ERROR_STATUS[payload.kind], { error: payload }, extra);
}

function refusal(
  kind: CanopyErrorPayload['kind'],
  message: string,
  extra: Record<string, string> = {},
): Response {
  return failure({ kind, message, retry: { kind: 'never' } }, extra);
}

function tooMany(retryAfterSeconds: number): Response {
  return failure(
    {
      kind: 'resource_exhausted',
      message: 'Too many requests. Try again later.',
      retry: { kind: 'same_request', delayMs: retryAfterSeconds * 1000 },
    },
    { 'retry-after': String(retryAfterSeconds) },
  );
}

async function readJson(request: Request, cap: number): Promise<unknown> {
  const text = await readCappedText(request, cap);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function isJson(request: Request): boolean {
  return /^application\/json(?:\s*;|$)/i.test(
    request.headers.get('content-type') ?? '',
  );
}

const ViewerCodeBodySchema = z.strictObject({ artifactId: z.uuid() });

export async function handleLiveArtifactViewerCode(
  request: Request,
): Promise<Response> {
  if (!isJson(request)) return refusal('invalid_argument', 'Expected JSON.');
  if (!isSameOriginBrowserWrite(request))
    return refusal('permission_denied', 'Invalid request origin.');
  if (getBearerToken(request) !== null)
    return refusal('capability_unavailable', 'Viewer codes are for browsers.');
  const clientIp = resolveTrustedClientIp(request);
  const parsed = ViewerCodeBodySchema.safeParse(await readJson(request, 1024));
  if (!parsed.success)
    return refusal('invalid_argument', 'Invalid viewer code request.');
  const config = liveArtifactServingConfig();
  if (config === null)
    return failure({
      kind: 'failed_precondition',
      message: 'Live artifacts are unavailable.',
      code: LIVE_ARTIFACT_ERROR_CODES.disabled,
      retry: { kind: 'never' },
    });
  try {
    const session = await getCurrentSessionUser(request, {
      allowAnonymous: true,
    });
    const viewer = await resolveSharedArtifactReadViewer(
      session.ok ? session.user : null,
    );
    const limited =
      viewer === null
        ? liveArtifactViewerCodeIpLimiter.consume(`ip:${clientIp ?? 'unknown'}`)
        : liveArtifactViewerCodeUserLimiter.consume(`user:${viewer.userId}`);
    if (!limited.ok) return tooMany(limited.retryAfterSeconds);
    const grant = await authorizeLiveArtifactViewerCode(
      viewer,
      parsed.data.artifactId.toLowerCase(),
    );
    if (!(await isLiveArtifactsEnabledForUserId(grant.hostUserId)))
      return failure({
        kind: 'failed_precondition',
        message: 'Live artifacts are unavailable.',
        code: LIVE_ARTIFACT_ERROR_CODES.disabled,
        retry: { kind: 'never' },
      });
    const artifactLimited = liveArtifactViewerCodeArtifactLimiter.consume(
      `artifact:${grant.artifactId}`,
    );
    if (!artifactLimited.ok) return tooMany(artifactLimited.retryAfterSeconds);
    const result = await mintLiveArtifactViewerCode(grant, viewer, config);
    countLiveArtifactView(grant, viewer, clientIp);
    return json(200, { result });
  } catch (error) {
    const mapped = mapSharedArtifactError(error, false);
    if (mapped instanceof WebCoreError) return failure(mapped.payload);
    logger.error('Live artifact viewer code failed', safeErrorMeta(error));
    return refusal(
      'unavailable',
      'Live artifacts are temporarily unavailable.',
    );
  }
}

const MAX_GATEWAY_BODY_BYTES = 64 * 1024;

async function beginGatewayCall<T>(
  request: Request,
  schema: z.ZodType<T>,
): Promise<{ readonly body: T } | Response> {
  if (!isLiveArtifactGatewayBearer(request.headers.get('authorization')))
    return json(401, { error: 'Unauthorized' });
  if (!isJson(request)) return json(415, { error: 'Expected JSON' });
  const parsed = schema.safeParse(
    await readJson(request, MAX_GATEWAY_BODY_BYTES),
  );
  if (!parsed.success) return json(400, { error: 'Invalid request' });
  return { body: parsed.data };
}

function serving(): boolean {
  return liveArtifactServingConfig() !== null;
}

export async function handleLiveArtifactAccessCheck(
  request: Request,
): Promise<Response> {
  const begun = await beginGatewayCall(
    request,
    LiveArtifactAccessCheckRequestSchema,
  );
  if (begun instanceof Response) return begun;
  try {
    return json(
      200,
      await checkLiveArtifactAccess(begun.body, { serving: serving() }),
    );
  } catch (error) {
    logger.error('Live artifact access check failed', safeErrorMeta(error));
    return json(503, { error: 'Unavailable' });
  }
}

export async function handleLiveArtifactPresence(
  request: Request,
): Promise<Response> {
  const begun = await beginGatewayCall(
    request,
    LiveArtifactPresenceRequestSchema,
  );
  if (begun instanceof Response) return begun;
  try {
    return json(
      200,
      await recordLiveArtifactPresence(begun.body, { serving: serving() }),
    );
  } catch (error) {
    logger.error('Live artifact presence failed', safeErrorMeta(error));
    return json(503, { error: 'Unavailable' });
  }
}

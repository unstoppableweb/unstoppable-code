import 'server-only';
import type { ReactElement } from 'react';
import { ImageResponse } from 'next/og';
import { after } from 'next/server';
import { z } from 'zod';
import type { WebBrandRuntime } from '@canopy/protocol/brand';
import {
  CORE_LIVE_ARTIFACT_INSTRUCTIONS,
  CORE_SHARED_ARTIFACT_INSTRUCTIONS,
  CORE_SHARED_ARTIFACT_QUERIES,
  LIVE_ARTIFACT_ERROR_CODES,
  SHARED_ARTIFACT_ERROR_CODES,
  SharedArtifactGetParamsSchema,
  SharedArtifactReportBodySchema,
  type CanopyErrorPayload,
} from '@canopy/protocol/canopy-core';
import {
  MAX_SHARED_ARTIFACT_POSTER_DIMENSION,
  SHARED_ARTIFACT_MEDIA_TYPE_HEADER,
} from '@canopy/protocol/shared-artifacts';
import { safeErrorMeta } from '@canopy/backend-logging';
import {
  loadCurrentAccountUser,
  type CurrentAccountUser,
} from '@/lib/account/auth-gate-service';
import { CANOPY_API_KEY_PREFIX, getBearerToken } from '@/lib/api-keys';
import { getBrandForCurrentRequest } from '@/lib/brand';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { resolveTrustedClientIp } from '@/lib/client-ip';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { getRequestOriginFromHeaders } from '@/lib/request-origin';
import { getCurrentSessionUser } from '@/lib/session-user';
import type { SharedArtifactViewer } from '@/lib/shared-resources/shared-artifact-auth';
import { isUuid } from '@/lib/uuid';
import {
  resolveWebCoreSession,
  type WebCoreSession,
} from '@/lib/web-core/connections';
import { callWebCoreOperation } from '@/lib/web-core/in-process';
import { WebCoreError } from '@/lib/web-core/operations';
import { isSharedArtifactPublicationDisabled } from './config';
import {
  SHARED_ARTIFACT_LINK_PREVIEW_SIZE,
  isSharedArtifactEffectivelyPublic,
  sharedArtifactKindPhrase,
} from './link-preview';
import { SHARED_ARTIFACT_GENERIC_TITLE } from './link-preview-title';
import {
  buildSharedArtifactCard,
  buildSharedArtifactGenericCard,
  type SharedArtifactCardPoster,
} from './link-preview-card';
import {
  sharedArtifactReadBudget,
  sharedArtifactReadReservationBytes,
} from './memory-budget';
import {
  sharedArtifactCardArtifactLimiter,
  sharedArtifactCardIpLimiter,
  sharedArtifactCardRenderPodLimiter,
  sharedArtifactContentReadIpLimiter,
  sharedArtifactContentReadPodLimiter,
  sharedArtifactContentReadViewerLimiter,
  sharedArtifactPublicReadArtifactLimiter,
  sharedArtifactPublicReadIpLimiter,
  sharedArtifactReportArtifactLimiter,
  sharedArtifactReportIpLimiter,
  sharedArtifactReportUserLimiter,
} from './rate-limit';
import {
  LIVE_ARTIFACT_HAS_NO_CONTENT,
  authorizeSharedArtifactContent,
  authorizeSharedArtifactPoster,
  readAnySharedArtifactForPage,
  readSharedArtifactCardSource,
  readSharedArtifactForPage,
  type AuthorizedSharedArtifactContent,
  type SharedArtifactCardSource,
  recordSharedArtifactView,
  resolveSharedArtifactReadViewer,
  sharedArtifactViewerKey,
} from './reads';
import { SharedArtifactError } from './service-core';
import { readSharedArtifactObject } from './storage';
import { acceptSharedArtifactUpload } from './uploads';
import { reportSharedArtifact } from './writes';

const logger = loggerFor('shared-artifact-routes');

export const SHARED_ARTIFACT_INERT_HEADERS: Readonly<Record<string, string>> = {
  'content-type': 'application/octet-stream',
  'x-content-type-options': 'nosniff',
  'content-disposition': 'attachment',
  'content-security-policy': 'sandbox',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex',
  'cross-origin-resource-policy': 'same-origin',
};

function inert(
  status: number,
  extra: Readonly<Record<string, string>> = {},
  body: ReadableStream<Uint8Array> | null = null,
): Response {
  return new Response(body, {
    status,
    headers: { ...SHARED_ARTIFACT_INERT_HEADERS, ...extra },
  });
}

const JSON_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

function json(
  status: number,
  body: unknown,
  extra: Record<string, string> = {},
) {
  return Response.json(body, {
    status,
    headers: { ...JSON_HEADERS, ...extra },
  });
}

export type SharedArtifactReadUserResolver = (
  request: Request,
) => Promise<CurrentAccountUser | null>;

async function resolveReadUser(
  request: Request,
): Promise<CurrentAccountUser | null> {
  if (getBearerToken(request) !== null) {
    const api = await getCurrentCanopyApiUser(request);
    if (
      !api.ok ||
      api.user.apiKeySource !== 'OAUTH_DESKTOP' ||
      api.user.isServiceAccount
    )
      return null;
    return loadCurrentAccountUser(api.user.id);
  }
  const session = await getCurrentSessionUser(request, {
    allowAnonymous: true,
  });
  return session.ok ? session.user : null;
}

function afterResponse(task: () => Promise<void>): void {
  const guardedTask = () =>
    task().catch((error: unknown) => {
      logger.warn(
        'Shared artifact view was not recorded',
        safeErrorMeta(error),
      );
    });
  try {
    after(guardedTask);
  } catch {
    void guardedTask();
  }
}

const READ_SLOT_RELEASE_MS = 3 * 60_000;
const READ_CHUNK_BYTES = 64 * 1024;
const READ_MIN_BYTES_PER_SECOND = 16 * 1024;
function readHoldCeilingMs(byteLength: number): number {
  return (
    READ_SLOT_RELEASE_MS +
    Math.ceil(byteLength / READ_MIN_BYTES_PER_SECOND) * 1000
  );
}

function holdingBody(
  bytes: Buffer<ArrayBuffer>,
  release: () => void,
): ReadableStream<Uint8Array> {
  let source: Buffer<ArrayBuffer> | null = bytes;
  let stream: ReadableStreamDefaultController<Uint8Array> | null = null;
  let released = false;
  let failsafe: ReturnType<typeof setTimeout> | undefined;
  const done = () => {
    source = null;
    if (released) return;
    released = true;
    clearTimeout(failsafe);
    clearTimeout(ceiling);
    release();
  };
  const cutOff = () => {
    stream?.error(new Error('The shared artifact body was not read in time.'));
    done();
  };
  const armFailsafe = () => {
    clearTimeout(failsafe);
    failsafe = setTimeout(cutOff, READ_SLOT_RELEASE_MS);
    failsafe.unref?.();
  };
  const ceiling = setTimeout(cutOff, readHoldCeilingMs(bytes.byteLength));
  ceiling.unref?.();
  armFailsafe();
  let offset = 0;
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        stream = controller;
      },
      pull(controller) {
        if (source === null) return;
        const end = Math.min(offset + READ_CHUNK_BYTES, source.byteLength);
        if (end > offset) controller.enqueue(source.subarray(offset, end));
        offset = end;
        if (offset >= source.byteLength) {
          controller.close();
          done();
          return;
        }
        armFailsafe();
      },
      cancel() {
        done();
      },
    },
    { highWaterMark: 0 },
  );
}

let unresolvedClientIpWarnedAt = 0;
function warnUnresolvedClientIp(): void {
  const now = Date.now();
  if (now - unresolvedClientIpWarnedAt < 60_000) return;
  unresolvedClientIpWarnedAt = now;
  logger.warn(
    'Shared artifact content read has no resolvable client IP; only the per-artifact read cap applies',
  );
}

function acquireViewerReadSlot(
  viewer: SharedArtifactViewer | null,
  clientIp: string | null,
  artifactId: string,
): (() => void) | null {
  if (viewer !== null)
    return sharedArtifactContentReadViewerLimiter.acquire(
      `user:${viewer.externalId}`,
    );
  if (clientIp === null) warnUnresolvedClientIp();
  const releaseArtifact = sharedArtifactContentReadViewerLimiter.acquire(
    `ip:${clientIp ?? 'unknown'}:artifact:${artifactId}`,
  );
  if (releaseArtifact === null || clientIp === null) return releaseArtifact;
  const releaseIp = sharedArtifactContentReadIpLimiter.acquire(
    `ip:${clientIp}`,
  );
  if (releaseIp === null) {
    releaseArtifact();
    return null;
  }
  return () => {
    releaseArtifact();
    releaseIp();
  };
}

function liveHasNoContent(): Response {
  return inert(
    404,
    {},
    new Blob([
      JSON.stringify({
        error: { code: LIVE_ARTIFACT_ERROR_CODES.noContent },
      }),
    ]).stream(),
  );
}

function etagMatches(header: string | null, etag: string): boolean {
  if (header === null) return false;
  return header
    .split(',')
    .map((value) => value.trim().replace(/^W\//, ''))
    .some((value) => value === etag || value === '*');
}

interface ReadCaller {
  readonly viewer: SharedArtifactViewer | null;
  readonly clientIp: string | null;
}

async function beginRead(
  request: Request,
  resolveUser: SharedArtifactReadUserResolver,
): Promise<ReadCaller | Response> {
  const destination = request.headers.get('sec-fetch-dest');
  if (destination !== null && destination !== 'empty') return inert(403);
  const user = await resolveUser(request);
  const viewer = await resolveSharedArtifactReadViewer(user);
  const clientIp = resolveTrustedClientIp(request);
  if (viewer === null) {
    const limited = sharedArtifactPublicReadIpLimiter.consume(
      `ip:${clientIp ?? 'unknown'}`,
    );
    if (!limited.ok)
      return inert(429, { 'retry-after': String(limited.retryAfterSeconds) });
  }
  return { viewer, clientIp };
}

async function serveStoredObject(
  request: Request,
  caller: ReadCaller,
  object: {
    readonly artifactId: string;
    readonly publicOnly: boolean;
    readonly stored: AuthorizedSharedArtifactContent['revision'];
    readonly onServed?: () => void;
  },
): Promise<Response> {
  const { viewer, clientIp } = caller;
  if (object.publicOnly) {
    const limited = sharedArtifactPublicReadArtifactLimiter.consume(
      `artifact:${object.artifactId}`,
    );
    if (!limited.ok)
      return inert(429, { 'retry-after': String(limited.retryAfterSeconds) });
  }
  const etag = `"${object.stored.sha256}"`;
  const served = {
    etag,
    [SHARED_ARTIFACT_MEDIA_TYPE_HEADER]: object.stored.mediaType,
  };
  const notModified = etagMatches(request.headers.get('if-none-match'), etag);
  if (request.method === 'HEAD')
    return notModified
      ? inert(304, served)
      : inert(200, {
          ...served,
          'content-length': String(object.stored.byteLength),
        });
  if (notModified) {
    object.onServed?.();
    return inert(304, served);
  }
  const releaseViewerSlot = acquireViewerReadSlot(
    viewer,
    clientIp,
    object.artifactId,
  );
  if (releaseViewerSlot === null) return inert(429, { 'retry-after': '1' });
  const releasePodSlot = sharedArtifactContentReadPodLimiter.acquire('pod');
  if (releasePodSlot === null) {
    releaseViewerSlot();
    return inert(503, { 'retry-after': '1' });
  }
  const reservation = sharedArtifactReadBudget.reserve(
    'pod',
    sharedArtifactReadReservationBytes(object.stored.byteLength),
  );
  if (!reservation.ok) {
    releasePodSlot();
    releaseViewerSlot();
    return inert(503, { 'retry-after': '1' });
  }
  const releaseSlot = () => {
    releasePodSlot();
    reservation.release();
    releaseViewerSlot();
  };
  let bytes: Buffer<ArrayBuffer>;
  try {
    bytes = await readSharedArtifactObject(object.stored);
  } catch (error) {
    releaseSlot();
    logger.error('Shared artifact content could not be read', {
      artifactId: object.artifactId,
      ...safeErrorMeta(error),
    });
    return inert(503);
  }
  object.onServed?.();
  return inert(
    200,
    { ...served, 'content-length': String(bytes.byteLength) },
    holdingBody(bytes, releaseSlot),
  );
}

export async function handleSharedArtifactContent(
  request: Request,
  rawArtifactId: string,
  resolveUser: SharedArtifactReadUserResolver = resolveReadUser,
): Promise<Response> {
  const caller = await beginRead(request, resolveUser);
  if (caller instanceof Response) return caller;
  if (!isUuid(rawArtifactId)) return inert(404);
  const content = await authorizeSharedArtifactContent(
    caller.viewer,
    rawArtifactId.toLowerCase(),
  );
  if (content === null) return inert(404);
  if (content === LIVE_ARTIFACT_HAS_NO_CONTENT) return liveHasNoContent();
  return serveStoredObject(request, caller, {
    artifactId: content.artifactId,
    publicOnly: content.publicOnly,
    stored: content.revision,
    onServed: () => {
      if (!content.countView) return;
      const viewerKey = sharedArtifactViewerKey(
        content.artifactId,
        caller.viewer,
        caller.clientIp,
      );
      afterResponse(() => recordSharedArtifactView(content, viewerKey));
    },
  });
}

const CARD_HEADERS: Readonly<Record<string, string>> = {
  'content-type': 'image/png',
  'cache-control': 'public, max-age=300',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex',
};
const DEGRADED_CARD_HEADERS: Readonly<Record<string, string>> = {
  ...CARD_HEADERS,
  'cache-control': 'no-store',
};
const GENERIC_CARD_HEADERS: Readonly<Record<string, string>> = {
  ...CARD_HEADERS,
  'cache-control': 'public, max-age=3600',
};

const CARD_RENDER_RESERVATION_BYTES =
  MAX_SHARED_ARTIFACT_POSTER_DIMENSION *
    MAX_SHARED_ARTIFACT_POSTER_DIMENSION *
    4 +
  SHARED_ARTIFACT_LINK_PREVIEW_SIZE.width *
    SHARED_ARTIFACT_LINK_PREVIEW_SIZE.height *
    4;

function cardPosterCopyBytes(byteLength: number): number {
  return Math.ceil(byteLength / 3) * 4 + byteLength;
}

function cardRefusal(
  status: number,
  extra: Readonly<Record<string, string>> = {},
): Response {
  return new Response(null, {
    status,
    headers: { ...JSON_HEADERS, 'x-robots-tag': 'noindex', ...extra },
  });
}

function limitCardRequest(clientIp: string | null): Response | null {
  const limited = sharedArtifactCardIpLimiter.consume(
    `ip:${clientIp ?? 'unknown'}`,
  );
  return limited.ok
    ? null
    : cardRefusal(429, { 'retry-after': String(limited.retryAfterSeconds) });
}

async function renderCardPng(card: ReactElement): Promise<ArrayBuffer> {
  return new ImageResponse(
    card,
    SHARED_ARTIFACT_LINK_PREVIEW_SIZE,
  ).arrayBuffer();
}

function cardResponse(
  png: ArrayBuffer,
  headers: Readonly<Record<string, string>>,
): Response {
  return new Response(png, {
    status: 200,
    headers: { ...headers, 'content-length': String(png.byteLength) },
  });
}

async function drawPublicCard(
  brand: WebBrandRuntime,
  source: SharedArtifactCardSource,
  clientIp: string | null,
): Promise<{ readonly png: ArrayBuffer; readonly degraded: boolean }> {
  const { artifact } = source;
  const text = {
    title: artifact.title,
    caption: sharedArtifactKindPhrase(artifact),
  };
  const textCard = async (degraded: boolean) => ({
    png: await renderCardPng(buildSharedArtifactCard(brand, text, null)),
    degraded,
  });
  if (
    artifact.kind === 'live' ||
    artifact.latestRevision.poster?.mediaType !== 'image/png'
  )
    return textCard(false);
  const stored = await source.readPoster();
  if (stored === null || stored.mediaType !== 'image/png')
    return textCard(false);
  const releaseViewerSlot = acquireViewerReadSlot(null, clientIp, artifact.id);
  if (releaseViewerSlot === null) return textCard(true);
  const releasePodSlot = sharedArtifactContentReadPodLimiter.acquire('pod');
  if (releasePodSlot === null) {
    releaseViewerSlot();
    return textCard(true);
  }
  const reservation = sharedArtifactReadBudget.reserve(
    'pod',
    sharedArtifactReadReservationBytes(stored.byteLength) +
      cardPosterCopyBytes(stored.byteLength) +
      CARD_RENDER_RESERVATION_BYTES,
  );
  if (!reservation.ok) {
    releasePodSlot();
    releaseViewerSlot();
    return textCard(true);
  }
  try {
    let bytes: Buffer<ArrayBuffer>;
    try {
      bytes = await readSharedArtifactObject(stored);
    } catch (error) {
      logger.warn('Shared artifact card poster could not be read', {
        artifactId: artifact.id,
        ...safeErrorMeta(error),
      });
      return await textCard(true);
    }
    const poster: SharedArtifactCardPoster = {
      dataUri: `data:image/png;base64,${bytes.toString('base64')}`,
      fit:
        artifact.kind === 'image' || artifact.kind === 'pdf'
          ? 'contain'
          : 'cover',
    };
    return {
      png: await renderCardPng(buildSharedArtifactCard(brand, text, poster)),
      degraded: false,
    };
  } finally {
    releasePodSlot();
    reservation.release();
    releaseViewerSlot();
  }
}

export async function handleSharedArtifactCard(
  request: Request,
  rawArtifactId: string,
): Promise<Response> {
  const clientIp = resolveTrustedClientIp(request);
  const limited = limitCardRequest(clientIp);
  if (limited !== null) return limited;
  if (!isUuid(rawArtifactId)) return cardRefusal(404);
  const source = await readSharedArtifactCardSource(
    rawArtifactId.toLowerCase(),
  );
  if (source === null || !isSharedArtifactEffectivelyPublic(source.artifact))
    return cardRefusal(404);
  const perArtifact = sharedArtifactCardArtifactLimiter.consume(
    `artifact:${source.artifact.id}`,
  );
  if (!perArtifact.ok)
    return cardRefusal(429, {
      'retry-after': String(perArtifact.retryAfterSeconds),
    });
  const releaseRender = sharedArtifactCardRenderPodLimiter.acquire('pod');
  if (releaseRender === null) return cardRefusal(503, { 'retry-after': '1' });
  try {
    const brand = await getBrandForCurrentRequest();
    const { png, degraded } = await drawPublicCard(brand, source, clientIp);
    return cardResponse(png, degraded ? DEGRADED_CARD_HEADERS : CARD_HEADERS);
  } catch (error) {
    logger.error('Shared artifact card could not be rendered', {
      artifactId: source.artifact.id,
      ...safeErrorMeta(error),
    });
    return cardRefusal(503, { 'retry-after': '1' });
  } finally {
    releaseRender();
  }
}

const genericCardPngs = new Map<string, Promise<ArrayBuffer>>();

function genericCardPng(brand: WebBrandRuntime): Promise<ArrayBuffer> {
  const cached = genericCardPngs.get(brand.id);
  if (cached !== undefined) return cached;
  const rendered = renderCardPng(
    buildSharedArtifactGenericCard(brand, SHARED_ARTIFACT_GENERIC_TITLE),
  );
  genericCardPngs.set(brand.id, rendered);
  rendered.catch(() => genericCardPngs.delete(brand.id));
  return rendered;
}

export async function handleSharedArtifactGenericCard(
  request: Request,
): Promise<Response> {
  const limited = limitCardRequest(resolveTrustedClientIp(request));
  if (limited !== null) return limited;
  const brand = await getBrandForCurrentRequest();
  try {
    return cardResponse(await genericCardPng(brand), GENERIC_CARD_HEADERS);
  } catch (error) {
    logger.error('Shared artifact generic card could not be rendered', {
      brandId: brand.id,
      ...safeErrorMeta(error),
    });
    return cardRefusal(503, { 'retry-after': '1' });
  }
}

export async function handleSharedArtifactPoster(
  request: Request,
  rawArtifactId: string,
  resolveUser: SharedArtifactReadUserResolver = resolveReadUser,
): Promise<Response> {
  const caller = await beginRead(request, resolveUser);
  if (caller instanceof Response) return caller;
  if (!isUuid(rawArtifactId)) return inert(404);
  const authorized = await authorizeSharedArtifactPoster(
    caller.viewer,
    rawArtifactId.toLowerCase(),
  );
  if (authorized === null) return inert(404);
  if (authorized === LIVE_ARTIFACT_HAS_NO_CONTENT) return liveHasNoContent();
  return serveStoredObject(request, caller, {
    artifactId: authorized.artifactId,
    publicOnly: authorized.publicOnly,
    stored: authorized.poster,
  });
}

export async function handleSharedArtifactUpload(
  request: Request,
  uploadId: string,
): Promise<Response> {
  if (getBearerToken(request) === null)
    return json(401, { error: 'Unauthorized' });
  const api = await getCurrentCanopyApiUser(request);
  if (!api.ok) return json(401, { error: 'Unauthorized' });
  if (api.user.apiKeySource !== 'OAUTH_DESKTOP' || api.user.isServiceAccount)
    return json(403, { error: 'Forbidden' });
  const user = await loadCurrentAccountUser(api.user.id);
  if (user === null || user.status !== 'ACTIVE' || user.isAnonymous)
    return json(403, { error: 'Forbidden' });
  if (isSharedArtifactPublicationDisabled())
    return json(403, {
      error: 'Publishing is paused',
      code: SHARED_ARTIFACT_ERROR_CODES.publicationDisabled,
    });
  const outcome = await acceptSharedArtifactUpload({
    userId: user.id,
    uploadId,
    contentLength: request.headers.get('content-length'),
    body: request.body,
  });
  if (outcome.ok)
    return new Response(null, { status: 204, headers: JSON_HEADERS });
  return json(
    outcome.status,
    { error: outcome.error },
    outcome.retryAfterSeconds === undefined
      ? {}
      : { 'retry-after': String(outcome.retryAfterSeconds) },
  );
}

const MAX_REPORT_BODY_BYTES = 8 * 1024;

export async function readCappedText(
  request: Request,
  cap: number,
): Promise<string | null> {
  if (request.body === null) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > cap) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function handleSharedArtifactReport(
  request: Request,
): Promise<Response> {
  const contentType = request.headers.get('content-type') ?? '';
  if (!/^application\/json(?:\s*;|$)/i.test(contentType))
    return json(415, { error: 'Expected JSON' });
  if (request.headers.get('sec-fetch-site') === 'cross-site')
    return json(403, { error: 'Invalid request origin' });
  const clientIp = resolveTrustedClientIp(request);
  const ipLimited = sharedArtifactReportIpLimiter.consume(
    `ip:${clientIp ?? 'unknown'}`,
  );
  if (!ipLimited.ok)
    return json(
      429,
      { error: 'Too many reports' },
      {
        'retry-after': String(ipLimited.retryAfterSeconds),
      },
    );
  const text = await readCappedText(request, MAX_REPORT_BODY_BYTES);
  if (text === null) return json(413, { error: 'The report is too large' });
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return json(400, { error: 'Invalid report' });
  }
  const parsed = SharedArtifactReportBodySchema.safeParse(raw);
  if (!parsed.success) return json(400, { error: 'Invalid report' });
  const body = parsed.data;

  const viewer = await resolveSharedArtifactReadViewer(
    await resolveReadUser(request),
  );
  if (viewer !== null) {
    const userLimited = sharedArtifactReportUserLimiter.consume(
      `user:${viewer.userId}`,
    );
    if (!userLimited.ok)
      return json(
        429,
        { error: 'Too many reports' },
        { 'retry-after': String(userLimited.retryAfterSeconds) },
      );
  }
  const visible = await readAnySharedArtifactForPage(viewer, body.artifactId);
  if (visible === null) return json(404, { error: 'Not found' });
  const artifactLimited = sharedArtifactReportArtifactLimiter.consume(
    `artifact:${visible.id}`,
  );
  if (!artifactLimited.ok)
    return json(
      429,
      { error: 'Too many reports' },
      {
        'retry-after': String(artifactLimited.retryAfterSeconds),
      },
    );
  try {
    await prisma.$transaction((tx) => reportSharedArtifact(tx, viewer, body));
  } catch (error) {
    if (
      error instanceof SharedArtifactError &&
      error.failure.kind === 'not_found'
    )
      return json(404, { error: 'Not found' });
    logger.error('Shared artifact report failed', {
      artifactId: body.artifactId,
      ...safeErrorMeta(error),
    });
    return json(503, { error: 'Reports are temporarily unavailable' });
  }
  return json(202, { received: true });
}

const OPERATION_DEFINITIONS = {
  ...CORE_SHARED_ARTIFACT_QUERIES,
  ...CORE_SHARED_ARTIFACT_INSTRUCTIONS,
  ...CORE_LIVE_ARTIFACT_INSTRUCTIONS,
};

export const SHARED_ARTIFACT_ROUTE_OPERATIONS = [
  'core.sharedArtifact.get',
  'core.sharedArtifact.list',
  'core.sharedArtifact.stage',
  'core.sharedArtifact.stagePoster',
  'core.sharedArtifact.commit',
  'core.sharedArtifact.updateAudience',
  'core.sharedArtifact.setPublic',
  'core.sharedArtifact.rename',
  'core.sharedArtifact.unshare',
  'core.sharedArtifact.report',
  'core.sharedArtifact.takedown',
  'core.sharedArtifact.republish',
  'core.sharedArtifact.grant.create',
  'core.sharedArtifact.grant.revoke',
  'core.sharedArtifact.live.create',
  'core.sharedArtifact.live.repoint',
  'core.sharedArtifact.live.connectorToken',
  'core.sharedArtifact.live.viewerCode',
  'core.sharedArtifact.viewer.list',
  'core.sharedArtifact.viewer.add',
  'core.sharedArtifact.viewer.remove',
] as const satisfies readonly (keyof typeof OPERATION_DEFINITIONS)[];
type RouteOperation = (typeof SHARED_ARTIFACT_ROUTE_OPERATIONS)[number];

function isRouteOperation(method: string): method is RouteOperation {
  return SHARED_ARTIFACT_ROUTE_OPERATIONS.some(
    (candidate) => candidate === method,
  );
}

export const MAX_SHARED_ARTIFACT_OPERATION_BODY_BYTES = 16 * 1024;

export const SHARED_ARTIFACT_OPERATION_STATUS: Readonly<
  Record<CanopyErrorPayload['kind'], number>
> = {
  invalid_argument: 400,
  unauthenticated: 401,
  permission_denied: 403,
  not_found: 404,
  capability_unavailable: 404,
  already_exists: 409,
  conflict: 409,
  failed_precondition: 409,
  resource_exhausted: 429,
  cancelled: 503,
  deadline_exceeded: 504,
  unavailable: 503,
  internal: 500,
};

function operationFailure(
  payload: CanopyErrorPayload,
  status: number = SHARED_ARTIFACT_OPERATION_STATUS[payload.kind],
  extra: Record<string, string> = {},
): Response {
  return json(status, { error: payload }, extra);
}

function operationRefusal(
  kind: CanopyErrorPayload['kind'],
  message: string,
  options: { readonly status?: number } = {},
): Response {
  const payload: CanopyErrorPayload = {
    kind,
    message,
    retry: { kind: 'never' },
  };
  return operationFailure(payload, options.status);
}

const OperationRequestSchema = z.strictObject({
  method: z.string().min(1).max(128),
  params: z.unknown(),
});

type OperationCaller =
  | { readonly type: 'nobody' }
  | { readonly type: 'session'; readonly session: WebCoreSession }
  | { readonly type: 'refused'; readonly response: Response };

async function resolveOperationCaller(
  request: Request,
): Promise<OperationCaller> {
  const bearer = getBearerToken(request);
  if (bearer !== null) {
    if (!bearer.startsWith(CANOPY_API_KEY_PREFIX))
      return {
        type: 'refused',
        response: operationRefusal('unauthenticated', 'Unauthorized.'),
      };
    const resolved = await resolveWebCoreSession(request);
    if (resolved instanceof Response)
      return {
        type: 'refused',
        response:
          resolved.status === 403
            ? operationRefusal('permission_denied', 'Forbidden.')
            : operationRefusal('unauthenticated', 'Unauthorized.'),
      };
    return { type: 'session', session: resolved };
  }
  const auth = await getCurrentSessionUser(request, { allowAnonymous: true });
  if (!auth.ok || auth.user.isAnonymous || auth.user.status !== 'ACTIVE')
    return { type: 'nobody' };
  const resolved = await resolveWebCoreSession(request);
  return resolved instanceof Response
    ? { type: 'nobody' }
    : { type: 'session', session: resolved };
}

const READ_METHODS: ReadonlySet<RouteOperation> = new Set([
  'core.sharedArtifact.get',
  'core.sharedArtifact.list',
]);

export function isSameOriginBrowserWrite(request: Request): boolean {
  const site = request.headers.get('sec-fetch-site');
  if (site !== null) return site === 'same-origin';
  const origin = request.headers.get('origin');
  if (origin === null || origin === 'null') return false;
  try {
    return origin === getRequestOriginFromHeaders(request).origin;
  } catch {
    return false;
  }
}

async function signedOutGet(
  request: Request,
  params: unknown,
): Promise<Response> {
  const limited = sharedArtifactPublicReadIpLimiter.consume(
    `ip:${resolveTrustedClientIp(request) ?? 'unknown'}`,
  );
  if (!limited.ok)
    return operationFailure(
      {
        kind: 'resource_exhausted',
        message: 'Too many requests. Try again later.',
        retry: {
          kind: 'same_request',
          delayMs: limited.retryAfterSeconds * 1000,
        },
      },
      429,
      { 'retry-after': String(limited.retryAfterSeconds) },
    );
  const parsed = SharedArtifactGetParamsSchema.safeParse(params);
  if (!parsed.success)
    return operationRefusal(
      'invalid_argument',
      'Invalid core.sharedArtifact.get params.',
    );
  const artifactId = parsed.data.artifactId.toLowerCase();
  const artifact =
    parsed.data.includeLive === true
      ? await readAnySharedArtifactForPage(null, artifactId)
      : await readSharedArtifactForPage(null, artifactId);
  if (artifact === null) return operationRefusal('not_found', 'Not found.');
  return json(200, { result: { artifact } });
}

export async function handleSharedArtifactOperation(
  request: Request,
): Promise<Response> {
  const contentType = request.headers.get('content-type') ?? '';
  if (!/^application\/json(?:\s*;|$)/i.test(contentType))
    return operationRefusal('invalid_argument', 'Expected JSON.', {
      status: 415,
    });
  if (request.headers.get('sec-fetch-site') === 'cross-site')
    return operationRefusal('permission_denied', 'Invalid request origin.');
  const text = await readCappedText(
    request,
    MAX_SHARED_ARTIFACT_OPERATION_BODY_BYTES,
  );
  if (text === null)
    return operationRefusal('invalid_argument', 'The request is too large.', {
      status: 413,
    });
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return operationRefusal('invalid_argument', 'Invalid request.');
  }
  const body = OperationRequestSchema.safeParse(raw);
  if (!body.success)
    return operationRefusal('invalid_argument', 'Invalid request.');
  const { method, params } = body.data;
  if (!isRouteOperation(method))
    return operationRefusal(
      'capability_unavailable',
      'This operation is not served here.',
    );

  const caller = await resolveOperationCaller(request);
  if (caller.type === 'refused') return caller.response;

  if (caller.type === 'session' && caller.session.user.isAnonymous)
    return operationRefusal(
      'capability_unavailable',
      'Shared artifacts are unavailable.',
    );

  try {
    if (caller.type === 'nobody') {
      if (method === 'core.sharedArtifact.get')
        return await signedOutGet(request, params);
      return operationRefusal('unauthenticated', 'Log in to continue.');
    }
    const { session } = caller;
    if (
      session.auth.kind === 'browser' &&
      !READ_METHODS.has(method) &&
      !isSameOriginBrowserWrite(request)
    )
      return operationRefusal('permission_denied', 'Invalid request origin.');
    const result = await callWebCoreOperation(
      session,
      method,
      params,
      OPERATION_DEFINITIONS[method].result,
    );
    return json(200, { result });
  } catch (error) {
    if (error instanceof WebCoreError) {
      if (error.cause !== undefined)
        logger.warn('Shared artifact operation refused', {
          method,
          kind: error.payload.kind,
          ...safeErrorMeta(error.cause),
        });
      return operationFailure(error.payload);
    }
    logger.error('Shared artifact operation failed', {
      method,
      ...safeErrorMeta(error),
    });
    return operationRefusal(
      'unavailable',
      'Shared artifacts are temporarily unavailable.',
    );
  }
}

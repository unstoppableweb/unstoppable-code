import { createHash } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

import type { Prisma } from '../../../../../../generated/client';
import { getCurrentCanopyApiUser } from '@/lib/canopy-api-auth';
import { canopyApiRefusal } from '@/lib/canopy-api-refusal';
import { v1Route } from '@/lib/observability/api-route';
import { prisma } from '@/lib/prisma';
import {
  SESSION_EXPORT_METADATA_SELECT,
  type SessionExportApiListResponse,
  toSessionExportApiItem,
} from '@/lib/session-exports/session-export-api';
import {
  MAX_BUNDLE_SIZE_BYTES,
  SessionExportParseError,
  parseSessionExportMetadata,
} from '@/lib/session-exports/session-export-metadata';
import { isUuid } from '@/lib/uuid';
import {
  RequestBodyTimeoutError,
  RequestBodyTooLargeError,
  contentLengthExceeds,
  parseMultipartFormData,
} from '@/lib/uploads/request-body-limit';

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const MAX_METADATA_SIZE_BYTES = 1024 * 1024;
const MAX_MULTIPART_BODY_SIZE_BYTES = MAX_BUNDLE_SIZE_BYTES + 2 * 1024 * 1024;
const MAX_CONCURRENT_SESSION_EXPORT_UPLOADS = 2;
export const MAX_SESSION_EXPORT_STORAGE_BYTES_PER_OWNER = 512 * 1024 * 1024;
export const MAX_SESSION_EXPORTS_PER_OWNER = 100;
const MAX_UNCOMPRESSED_SESSION_EXPORT_BYTES = 512 * 1024 * 1024;
const MAX_QUOTA_TRANSACTION_ATTEMPTS = 3;
const activeUploadOwnerIds = new Set<number>();
let activeUploadCount = 0;

class SessionExportStorageQuotaExceededError extends Error {}

function jsonError(status: number, error: string) {
  return Response.json({ error }, { status });
}

function acquireUploadSlot(ownerUserId: number): (() => void) | null {
  if (
    activeUploadCount >= MAX_CONCURRENT_SESSION_EXPORT_UPLOADS ||
    activeUploadOwnerIds.has(ownerUserId)
  ) {
    return null;
  }

  activeUploadCount += 1;
  activeUploadOwnerIds.add(ownerUserId);
  let released = false;

  return () => {
    if (released) {
      return;
    }

    released = true;
    activeUploadCount -= 1;
    activeUploadOwnerIds.delete(ownerUserId);
  };
}

function isTransactionWriteConflict(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'P2034'
  );
}

async function isValidGzipBundle(bundle: Uint8Array): Promise<boolean> {
  let uncompressedBytes = 0;

  try {
    await pipeline(
      Readable.from([bundle]),
      createGunzip(),
      new Writable({
        write(chunk: Buffer, _encoding, callback) {
          uncompressedBytes += chunk.byteLength;
          if (uncompressedBytes > MAX_UNCOMPRESSED_SESSION_EXPORT_BYTES) {
            callback(new Error('Uncompressed session export is too large'));
            return;
          }
          callback();
        },
      }),
    );
    return true;
  } catch {
    return false;
  }
}

function parseLimit(value: string | null): number {
  if (value == null || value === '') {
    return DEFAULT_LIMIT;
  }

  if (!/^\d+$/.test(value)) {
    throw new Error('limit must be a positive integer');
  }

  const limit = Number(value);

  if (!Number.isSafeInteger(limit)) {
    throw new Error('limit must be a positive integer');
  }

  return Math.min(Math.max(limit, 1), MAX_LIMIT);
}

function decodeCursor(cursor: string): { updatedAt: Date; externalId: string } {
  try {
    const decoded = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    ) as { updatedAt?: string; externalId?: string };

    if (
      typeof decoded.updatedAt !== 'string' ||
      typeof decoded.externalId !== 'string' ||
      !isUuid(decoded.externalId)
    ) {
      throw new Error();
    }

    const updatedAt = new Date(decoded.updatedAt);

    if (Number.isNaN(updatedAt.getTime())) {
      throw new Error();
    }

    return { updatedAt, externalId: decoded.externalId };
  } catch {
    throw new Error('cursor must be a valid pagination cursor');
  }
}

function encodeCursor(updatedAt: Date, externalId: string): string {
  return Buffer.from(
    JSON.stringify({ updatedAt: updatedAt.toISOString(), externalId }),
    'utf8',
  ).toString('base64url');
}

async function listSessionExports(request: Request) {
  const authResult = await getCurrentCanopyApiUser(request);

  if (!authResult.ok) {
    return canopyApiRefusal(authResult);
  }

  const searchParams = new URL(request.url).searchParams;
  let limit: number;
  let cursor: ReturnType<typeof decodeCursor> | null;

  try {
    limit = parseLimit(searchParams.get('limit'));
    const cursorValue = searchParams.get('cursor');
    cursor = cursorValue ? decodeCursor(cursorValue) : null;
  } catch (error) {
    return jsonError(
      400,
      error instanceof Error ? error.message : 'Invalid query parameters',
    );
  }

  const q = searchParams.get('q')?.trim();
  const where: Prisma.SessionExportWhereInput = {
    ownerUserId: authResult.user.id,
  };

  if (q) {
    where.title = { contains: q, mode: 'insensitive' };
  }

  if (cursor) {
    where.OR = [
      { updatedAt: { lt: cursor.updatedAt } },
      {
        AND: [
          { updatedAt: cursor.updatedAt },
          { externalId: { lt: cursor.externalId } },
        ],
      },
    ];
  }

  const sessionExports = await prisma.sessionExport.findMany({
    where,
    select: SESSION_EXPORT_METADATA_SELECT,
    orderBy: [{ updatedAt: 'desc' }, { externalId: 'desc' }],
    take: limit + 1,
  });
  const page = sessionExports.slice(0, limit);
  const responseBody: SessionExportApiListResponse = {
    data: page.map(toSessionExportApiItem),
    nextCursor:
      sessionExports.length > limit
        ? encodeCursor(
            page[page.length - 1]!.updatedAt,
            page[page.length - 1]!.externalId,
          )
        : null,
  };

  return Response.json(responseBody);
}

async function createSessionExport(request: Request, ownerUserId: number) {
  const contentLength = request.headers.get('content-length');

  if (contentLengthExceeds(contentLength, MAX_MULTIPART_BODY_SIZE_BYTES)) {
    return jsonError(413, 'Session export upload is too large');
  }

  let formData: FormData;

  try {
    formData = await parseMultipartFormData(
      request,
      MAX_MULTIPART_BODY_SIZE_BYTES,
    );
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      return jsonError(413, 'Session export upload is too large');
    }

    if (error instanceof RequestBodyTimeoutError) {
      return jsonError(408, 'Session export upload timed out');
    }

    return jsonError(400, 'Request body must be valid multipart form data');
  }

  const metadataPart = formData.get('metadata');
  const bundlePart = formData.get('bundle');

  if (typeof metadataPart !== 'string') {
    return jsonError(400, 'metadata must be a JSON string form field');
  }

  if (Buffer.byteLength(metadataPart, 'utf8') > MAX_METADATA_SIZE_BYTES) {
    return jsonError(413, 'Session export metadata must be at most 1 MiB');
  }

  if (!bundlePart || typeof bundlePart === 'string') {
    return jsonError(400, 'bundle must be a binary form field');
  }

  if (bundlePart.size > MAX_BUNDLE_SIZE_BYTES) {
    return jsonError(413, 'Session export bundle must be at most 32 MiB');
  }

  let metadata: ReturnType<typeof parseSessionExportMetadata>;

  try {
    metadata = parseSessionExportMetadata(JSON.parse(metadataPart));
  } catch (error) {
    const message =
      error instanceof SessionExportParseError
        ? error.message
        : 'metadata must contain valid JSON';
    return jsonError(400, message);
  }

  const bundle = new Uint8Array(await bundlePart.arrayBuffer());

  if (bundle.byteLength < 2 || bundle[0] !== 0x1f || bundle[1] !== 0x8b) {
    return jsonError(400, 'Session export bundle must be gzip data');
  }

  if (!(await isValidGzipBundle(bundle))) {
    return jsonError(400, 'Session export bundle must be valid gzip data');
  }

  const contentHash = createHash('sha256').update(bundle).digest('hex');

  if (contentHash !== metadata.contentHash) {
    return jsonError(400, 'Session export bundle contentHash does not match');
  }

  let sessionExport: Parameters<typeof toSessionExportApiItem>[0] | null = null;

  for (
    let attempt = 1;
    attempt <= MAX_QUOTA_TRANSACTION_ATTEMPTS;
    attempt += 1
  ) {
    try {
      sessionExport = await prisma.$transaction(
        async (transaction) => {
          const storageUsage = await transaction.sessionExport.aggregate({
            where: { ownerUserId },
            _sum: { sizeBytes: true },
            _count: { _all: true },
          });
          const storedBytes = storageUsage._sum.sizeBytes ?? 0;

          if (
            storageUsage._count._all >= MAX_SESSION_EXPORTS_PER_OWNER ||
            storedBytes + bundle.byteLength >
              MAX_SESSION_EXPORT_STORAGE_BYTES_PER_OWNER
          ) {
            throw new SessionExportStorageQuotaExceededError();
          }

          return transaction.sessionExport.create({
            data: {
              title: metadata.title,
              workspaceName: metadata.workspaceName,
              workspaceType: metadata.workspaceType,
              manifestVersion: metadata.manifestVersion,
              appVersion: metadata.appVersion,
              sourceChatId: metadata.sourceChatId,
              claudeSessionId: metadata.claudeSessionId ?? null,
              codexThreadId: metadata.codexThreadId ?? null,
              repos: metadata.repos as unknown as Prisma.InputJsonValue,
              sizeBytes: bundle.byteLength,
              contentHash,
              bundle,
              ownerUserId,
            },
            select: SESSION_EXPORT_METADATA_SELECT,
          });
        },
        { isolationLevel: 'Serializable' },
      );
      break;
    } catch (error) {
      if (error instanceof SessionExportStorageQuotaExceededError) {
        return jsonError(413, 'Session export storage quota exceeded');
      }

      if (isTransactionWriteConflict(error)) {
        if (attempt < MAX_QUOTA_TRANSACTION_ATTEMPTS) {
          continue;
        }

        return Response.json(
          { error: 'Session export upload conflicted; retry the request' },
          { status: 503, headers: { 'Retry-After': '1' } },
        );
      }

      throw error;
    }
  }

  if (!sessionExport) {
    return jsonError(500, 'Session export could not be created');
  }

  return Response.json(toSessionExportApiItem(sessionExport), { status: 201 });
}

async function uploadSessionExport(request: Request) {
  const authResult = await getCurrentCanopyApiUser(request);

  if (!authResult.ok) {
    return canopyApiRefusal(authResult);
  }

  const releaseUploadSlot = acquireUploadSlot(authResult.user.id);

  if (!releaseUploadSlot) {
    return Response.json(
      { error: 'Another session export upload is already in progress' },
      {
        status: 429,
        headers: { 'Retry-After': '5' },
      },
    );
  }

  try {
    return await createSessionExport(request, authResult.user.id);
  } finally {
    releaseUploadSlot();
  }
}

export const GET = v1Route('canopy/session-exports', listSessionExports);
export const POST = v1Route('canopy/session-exports', uploadSessionExport);

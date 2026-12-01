import 'server-only';
import { createHash } from 'node:crypto';
import { safeErrorMeta } from '@canopy/backend-logging';
import { Prisma } from '../../../generated/client';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { isUuid } from '@/lib/uuid';
import {
  checkSharedArtifactContent,
  isSharedArtifactPosterValid,
} from './content';
import {
  sharedArtifactUploadBudget,
  sharedArtifactUploadReservationBytes,
} from './memory-budget';
import {
  createSharedArtifactDataKey,
  sharedArtifactObjectKey,
  unwrapSharedArtifactDataKey,
  writeSharedArtifactObject,
} from './storage';

const logger = loggerFor('shared-artifact-uploads');

/** The upload route's answer; the route maps it to a response. */
export type SharedArtifactUploadOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly status: 404 | 408 | 409 | 411 | 422 | 429 | 503;
      readonly error: string;
      /** Set on 429 and on the busy 503: when to try again. */
      readonly retryAfterSeconds?: number;
    };

const fail = (
  status: 404 | 408 | 409 | 411 | 422 | 429 | 503,
  error: string,
  retryAfterSeconds?: number,
): SharedArtifactUploadOutcome =>
  retryAfterSeconds === undefined
    ? { ok: false, status, error }
    : { ok: false, status, error, retryAfterSeconds };

const OUTCOME_OK: SharedArtifactUploadOutcome = { ok: true };

/**
 * How long one upload may take to send its body before it is cut off: a
 * minute plus the time its bytes take at 64 KiB/s, the slowest link an upload
 * is guaranteed to finish on (about three minutes for 8 MiB).
 */
const UPLOAD_MIN_BYTES_PER_SECOND = 64 * 1024;
function sharedArtifactUploadDeadlineMs(byteLength: number): number {
  return 60_000 + Math.ceil(byteLength / UPLOAD_MIN_BYTES_PER_SECOND) * 1000;
}

/**
 * Reads exactly `length` bytes, hashing as they arrive; more or fewer bytes
 * is `mismatch`. The buffer never grows past `length`. A body still arriving
 * after the deadline is cancelled (`timeout`), so a stalled client cannot
 * hold an upload slot.
 */
async function readExactly(
  body: ReadableStream<Uint8Array>,
  length: number,
): Promise<
  | { kind: 'read'; bytes: Buffer; sha256: string }
  | { kind: 'mismatch' }
  | { kind: 'timeout' }
> {
  const reader = body.getReader();
  const hash = createHash('sha256');
  const bytes = Buffer.alloc(length);
  let offset = 0;
  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    void reader.cancel().catch(() => undefined);
  }, sharedArtifactUploadDeadlineMs(length));
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.byteLength > length) {
        await reader.cancel().catch(() => undefined);
        return { kind: 'mismatch' };
      }
      bytes.set(value, offset);
      hash.update(value);
      offset += value.byteLength;
    }
  } finally {
    clearTimeout(deadline);
    reader.releaseLock();
  }
  if (timedOut) return { kind: 'timeout' };
  if (offset !== length) return { kind: 'mismatch' };
  return { kind: 'read', bytes, sha256: hash.digest('hex') };
}

/**
 * `PUT /api/v1/shared-artifacts/uploads/<id>` (CAN-8016), after the route
 * authenticated a desktop key and checked the flag and publication switch.
 * Nothing is stored unless the bytes match the staged length and SHA-256 and
 * pass the content check. A repeat of a completed upload answers the same
 * success with one object.
 */
export async function acceptSharedArtifactUpload(input: {
  readonly userId: number;
  readonly uploadId: string;
  readonly contentLength: string | null;
  readonly body: ReadableStream<Uint8Array> | null;
}): Promise<SharedArtifactUploadOutcome> {
  if (!isUuid(input.uploadId)) return fail(404, 'Not found');
  const upload = await prisma.sharedArtifactUpload.findUnique({
    where: { externalId: input.uploadId.toLowerCase() },
    select: {
      id: true,
      externalId: true,
      createdByUserId: true,
      mediaType: true,
      declaredHash: true,
      declaredByteLength: true,
      posterForUploadId: true,
      status: true,
      expiresAt: true,
    },
  });
  if (upload === null || upload.createdByUserId !== input.userId)
    return fail(404, 'Not found');
  if (upload.status === 'COMMITTED' || upload.expiresAt <= new Date())
    return fail(409, 'The upload is no longer open');

  // Both length checks run before any body byte is read.
  if (input.contentLength === null)
    return fail(411, 'Content-Length is required');
  if (
    !/^(?:0|[1-9]\d*)$/.test(input.contentLength) ||
    Number(input.contentLength) !== upload.declaredByteLength
  )
    return fail(422, 'Content-Length does not match the staged length');
  if (input.body === null) return fail(422, 'The body is empty');
  // P15 bounds one account's staged uploads, not its requests. Each request
  // holds its plaintext, its ciphertext and the cipher's working chunks
  // until it answers, so it reserves those bytes before reading the body:
  // against its account's share of the pod and the pod's whole upload
  // budget (memory-budget.ts), beside the count caps that bound open
  // request streams.
  const mine = inFlightUploadsByUser.get(input.userId) ?? 0;
  if (mine >= MAX_IN_FLIGHT_UPLOADS_PER_USER) return accountBusy();
  if (inFlightUploads >= MAX_IN_FLIGHT_UPLOADS) return podBusy();
  const reservation = sharedArtifactUploadBudget.reserve(
    `user:${input.userId}`,
    sharedArtifactUploadReservationBytes(upload.declaredByteLength),
  );
  if (!reservation.ok)
    return reservation.refusedBy === 'key' ? accountBusy() : podBusy();
  inFlightUploads += 1;
  inFlightUploadsByUser.set(input.userId, mine + 1);
  try {
    return await storeUpload(upload, input.body);
  } finally {
    reservation.release();
    inFlightUploads -= 1;
    const left = (inFlightUploadsByUser.get(input.userId) ?? 1) - 1;
    if (left > 0) inFlightUploadsByUser.set(input.userId, left);
    else inFlightUploadsByUser.delete(input.userId);
  }
}

/** Uploads this process buffers at once. */
const MAX_IN_FLIGHT_UPLOADS = 16;
/** Uploads one account may buffer at once in this process. */
const MAX_IN_FLIGHT_UPLOADS_PER_USER = 3;
const UPLOAD_RETRY_AFTER_SECONDS = 5;
let inFlightUploads = 0;
/** Entries exist only while an upload runs, so the map never outgrows the pod cap. */
const inFlightUploadsByUser = new Map<number, number>();

/** This account already holds its share of the pod's upload buffers. */
const accountBusy = () =>
  fail(
    429,
    'Too many of your uploads are in progress. Try again shortly.',
    UPLOAD_RETRY_AFTER_SECONDS,
  );
/** The pod's upload buffers are full. */
const podBusy = () =>
  fail(
    503,
    'Too many uploads are in progress. Try again shortly.',
    UPLOAD_RETRY_AFTER_SECONDS,
  );

async function storeUpload(
  upload: {
    readonly id: number;
    readonly externalId: string;
    readonly mediaType: string;
    readonly declaredHash: string;
    readonly declaredByteLength: number;
    readonly posterForUploadId: number | null;
  },
  body: ReadableStream<Uint8Array>,
): Promise<SharedArtifactUploadOutcome> {
  const read = await readExactly(body, upload.declaredByteLength);
  if (read.kind === 'timeout')
    return fail(408, 'The upload took too long to send');
  if (read.kind === 'mismatch' || read.sha256 !== upload.declaredHash)
    return fail(422, 'The bytes do not match the staged length and SHA-256');
  // A poster (CAN-8231) is checked as a bounded PNG or WebP; content by its
  // media type, which also counts a site bundle's pages.
  let sitePageCount: number | null = null;
  if (upload.posterForUploadId !== null) {
    if (!isSharedArtifactPosterValid(upload.mediaType, read.bytes))
      return fail(422, 'The poster is not a PNG or WebP of a supported size');
  } else {
    const checked = checkSharedArtifactContent(upload.mediaType, read.bytes);
    if (!checked.valid)
      return fail(422, 'The content is not valid for its media type');
    sitePageCount = checked.sitePageCount ?? null;
  }

  const objectKey = sharedArtifactObjectKey(upload.externalId);
  try {
    // Claim the data key first, so concurrent requests encrypt under one key.
    const fresh = createSharedArtifactDataKey(objectKey);
    const claimed = await prisma.sharedArtifactUpload.updateMany({
      where: { id: upload.id, status: 'OPEN', objectKey: null },
      data: {
        objectKey,
        encryptedDataKey: fresh.encryptedDataKey,
        encryptionKeyVersion: fresh.encryptionKeyVersion,
      },
    });
    let dataKey = fresh.dataKey;
    if (claimed.count === 0) {
      const current = await prisma.sharedArtifactUpload.findUnique({
        where: { id: upload.id },
        select: {
          status: true,
          objectKey: true,
          encryptedDataKey: true,
          encryptionKeyVersion: true,
        },
      });
      if (current === null || current.status === 'COMMITTED')
        return fail(409, 'The upload is no longer open');
      // A completed upload: the bytes were verified above; nothing to write.
      if (current.status === 'UPLOADED') return OUTCOME_OK;
      if (
        current.objectKey !== objectKey ||
        current.encryptedDataKey === null ||
        current.encryptionKeyVersion === null
      )
        return fail(409, 'The upload is no longer open');
      dataKey = unwrapSharedArtifactDataKey({
        objectKey,
        encryptedDataKey: current.encryptedDataKey,
        encryptionKeyVersion: current.encryptionKeyVersion,
      });
    }

    await writeSharedArtifactObject({
      objectKey,
      plaintext: read.bytes,
      dataKey,
    });

    const marked = await prisma.sharedArtifactUpload.updateMany({
      where: { id: upload.id, status: 'OPEN' },
      data: { status: 'UPLOADED', uploadedAt: new Date(), sitePageCount },
    });
    if (marked.count === 0) {
      const current = await prisma.sharedArtifactUpload.findUnique({
        where: { id: upload.id },
        select: { status: true },
      });
      if (current?.status === 'UPLOADED') return OUTCOME_OK;
      if (current === null) {
        // Collected mid-request: the row's delete trigger may have run before
        // the object existed, so queue the key again.
        await prisma.$executeRaw(Prisma.sql`
          INSERT INTO shared_artifact_object_deletions (object_key)
          VALUES (${objectKey})
          ON CONFLICT (object_key) DO NOTHING
        `);
      }
      return fail(409, 'The upload is no longer open');
    }
    return OUTCOME_OK;
  } catch (error) {
    logger.error('Shared artifact upload storage failed', {
      uploadId: upload.externalId,
      ...safeErrorMeta(error),
    });
    return fail(503, 'Storage is temporarily unavailable');
  }
}

// Signed transfer tokens for the server-relayed upload and download route
// (CAN-7960). Non-GCS backends hand clients only the server's own origin:
// `PUT|GET /api/v1/storage/transfers?token=…`. The token is the route's only
// gate (it has no session and no rate limit), so it fixes the operation, the
// store, the key, the exact length, the signed content type, the headers the
// client must send, the metadata to store and the download disposition.
//
// The signers mint a target only for a key the relay serves
// (`transfer-key-policy.ts`, CAN-8151), so an issuer that drifts outside that
// rule fails here instead of handing out a URL that answers 404.
//
// Signed with `BETTER_AUTH_SECRET(S)` through the email signed-token helper
// (rotation included), context `storage-transfer:v1`. Like a GCS signed URL, a
// token stays usable until it expires.

import { z } from 'zod';
import {
  createSignedToken,
  verifySignedToken,
  type SignedTokenOptions,
} from '@/lib/email/signed-token';
import type { EnvSource } from '@/lib/config/env';
import { serverOrigin } from './config';
import { STORAGE_TRANSFER_PATH } from './paths';
import { lowercaseMetadata } from './keys';
import { assertRelayTransferKey } from './transfer-key-policy';
import {
  OBJECT_STORE_NAMES,
  type DownloadTarget,
  type DownloadTargetOptions,
  type ObjectStoreName,
  type UploadTarget,
  type UploadTargetOptions,
} from './port';

export const STORAGE_TRANSFER_TOKEN_CONTEXT = 'storage-transfer:v1';
/** The header prefix metadata travels under; the GCS wire name on every backend. */
export const METADATA_HEADER_PREFIX = 'x-goog-meta-';

const decimal = z.string().regex(/^(?:0|[1-9]\d*)$/);
const headerMap = z.record(z.string(), z.string());

const uploadPayload = z.strictObject({
  op: z.literal('put'),
  store: z.enum(OBJECT_STORE_NAMES),
  key: z.string().min(1),
  /** Exact content length, in decimal. */
  length: decimal,
  contentType: z.string().min(1).optional(),
  /** Lowercase header name to exact value; the client must send each. */
  headers: headerMap,
  metadata: headerMap,
  exp: z.number().int(),
});

const downloadPayload = z.strictObject({
  op: z.literal('get'),
  store: z.enum(OBJECT_STORE_NAMES),
  key: z.string().min(1),
  disposition: z.literal('attachment'),
  exp: z.number().int(),
});

const transferPayload = z.discriminatedUnion('op', [
  uploadPayload,
  downloadPayload,
]);

export type UploadTransfer = z.infer<typeof uploadPayload>;
export type DownloadTransfer = z.infer<typeof downloadPayload>;
export type TransferPayload = z.infer<typeof transferPayload>;

/**
 * The helper takes a fixed `ttlSeconds` and writes `exp` in whole seconds, so
 * the options are built per call from the requested expiry, rounded up.
 */
function tokenOptions(ttlSeconds: number): SignedTokenOptions<TransferPayload> {
  return {
    context: STORAGE_TRANSFER_TOKEN_CONTEXT,
    schema: transferPayload,
    ttlSeconds,
    purpose: 'storage transfer URLs',
  };
}

function ttlUntil(expiresAt: Date, now: Date): number {
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const expSeconds = Math.ceil(expiresAt.getTime() / 1000);
  return Math.max(1, expSeconds - nowSeconds);
}

function transferUrl(token: string, env: EnvSource): string {
  return `${serverOrigin(env)}${STORAGE_TRANSFER_PATH}?token=${encodeURIComponent(token)}`;
}

/**
 * An upload target on the relay, for the `local` and `s3` backends. Throws
 * `ObjectStoreError` (status 400) for a key the relay does not serve.
 */
export function createRelayUploadTarget(
  store: ObjectStoreName,
  key: string,
  options: UploadTargetOptions,
  env: EnvSource = process.env,
  now: Date = new Date(),
): UploadTarget {
  assertRelayTransferKey(store, 'put', key);
  const length = options.contentLength.toString();
  const metadata = lowercaseMetadata(options.metadata);
  const metadataHeaders: Record<string, string> = {};
  for (const [name, value] of Object.entries(metadata)) {
    metadataHeaders[`${METADATA_HEADER_PREFIX}${name}`] = value;
  }
  const claims: Omit<UploadTransfer, 'exp'> = {
    op: 'put',
    store,
    key,
    length,
    ...(options.contentType === undefined
      ? {}
      : { contentType: options.contentType }),
    headers: metadataHeaders,
    metadata,
  };
  const token = createSignedToken(
    tokenOptions(ttlUntil(options.expiresAt, now)),
    claims,
    env,
    now,
  );
  return {
    url: transferUrl(token, env),
    method: 'PUT',
    headers: { 'Content-Length': length, ...metadataHeaders },
  };
}

/**
 * A download target on the relay, for the `local` and `s3` backends. Throws
 * `ObjectStoreError` (status 400) for a key the relay does not serve.
 */
export function createRelayDownloadTarget(
  store: ObjectStoreName,
  key: string,
  options: DownloadTargetOptions,
  env: EnvSource = process.env,
  now: Date = new Date(),
): DownloadTarget {
  assertRelayTransferKey(store, 'get', key);
  const claims: Omit<DownloadTransfer, 'exp'> = {
    op: 'get',
    store,
    key,
    disposition: options.disposition,
  };
  const token = createSignedToken(
    tokenOptions(ttlUntil(options.expiresAt, now)),
    claims,
    env,
    now,
  );
  return { url: transferUrl(token, env) };
}

/**
 * The verified payload, or null for a forged, malformed or expired token. The
 * caller cannot tell those apart, which is intended.
 */
export function verifyTransferToken(
  token: string,
  env: EnvSource = process.env,
  now: Date = new Date(),
): TransferPayload | null {
  try {
    return verifySignedToken(tokenOptions(1), token, env, now);
  } catch {
    // No signing secret configured: no token can be valid.
    return null;
  }
}

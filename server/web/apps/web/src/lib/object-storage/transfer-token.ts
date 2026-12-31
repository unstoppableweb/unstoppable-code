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
export const METADATA_HEADER_PREFIX = 'x-goog-meta-';

const decimal = z.string().regex(/^(?:0|[1-9]\d*)$/);
const headerMap = z.record(z.string(), z.string());

const uploadPayload = z.strictObject({
  op: z.literal('put'),
  store: z.enum(OBJECT_STORE_NAMES),
  key: z.string().min(1),
  length: decimal,
  contentType: z.string().min(1).optional(),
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

export function verifyTransferToken(
  token: string,
  env: EnvSource = process.env,
  now: Date = new Date(),
): TransferPayload | null {
  try {
    return verifySignedToken(tokenOptions(1), token, env, now);
  } catch {
    return null;
  }
}

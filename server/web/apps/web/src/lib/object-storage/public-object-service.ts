// Public avatar and logo serving for the `local` and `s3` backends (CAN-7960),
// behind `GET /api/v1/storage/public/[...key]`.
//
// The GCS public bucket is unauthenticated, and emails and the desktop load
// these URLs without a web session, so this route reads no session. It serves
// only the avatar and logo prefixes, only PNG, JPEG and GIF, and only when the
// key's extension and the stored content type agree. Commits validate magic
// bytes before publishing whenever moderation is off or the backend is not
// GCS (`uploads/gcs-storage.ts`). Responses are sandboxed and never sniffed.
// No same-origin resource policy: the desktop renderer loads these images from
// another origin.

import type { EnvSource } from '@/lib/config/env';
import { resolveStorageBackend } from '@/lib/config/storage-settings';
import {
  AVATAR_OBJECT_PREFIX,
  ORG_LOGO_OBJECT_PREFIX,
  ORG_MEMBER_AVATAR_OBJECT_PREFIX,
} from '@/lib/uploads/gcs-config';
import { imageMimeTypeForKey } from '@/lib/moderation/image-signature';
import { isNotFound } from './errors';
import { getObjectStore } from './index';
import { isValidObjectKey } from './keys';

const PUBLIC_PREFIXES = [
  AVATAR_OBJECT_PREFIX,
  ORG_LOGO_OBJECT_PREFIX,
  ORG_MEMBER_AVATAR_OBJECT_PREFIX,
].map((prefix) => `${prefix}/`);

/** Keys contain a UUID, so a served object never changes. */
const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';

const BASE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; sandbox",
} as const;

function notFound(): Response {
  return new Response(null, {
    status: 404,
    headers: { ...BASE_HEADERS, 'Cache-Control': 'no-store' },
  });
}

function mediaType(value: string | undefined): string | null {
  if (value === undefined) return null;
  const base = value.split(';')[0]?.trim().toLowerCase() ?? '';
  return base === '' ? null : base;
}

/** The public key the route segments name, or null for anything not served. */
export function publicObjectKey(segments: readonly string[]): string | null {
  const key = segments.join('/');
  if (!isValidObjectKey(key)) return null;
  if (!PUBLIC_PREFIXES.some((prefix) => key.startsWith(prefix))) return null;
  return imageMimeTypeForKey(key) === null ? null : key;
}

export async function handlePublicObjectGet(
  segments: readonly string[],
  env: EnvSource = process.env,
): Promise<Response> {
  let backend: string;
  try {
    backend = resolveStorageBackend(env);
  } catch {
    return notFound();
  }
  if (backend === 'gcs') return notFound();

  const key = publicObjectKey(segments);
  if (key === null) return notFound();
  const contentType = imageMimeTypeForKey(key);
  if (contentType === null) return notFound();

  const store = await getObjectStore('public', env);
  let bytes: Buffer;
  try {
    const head = await store.head(key);
    if (mediaType(head.contentType) !== contentType) return notFound();
    bytes = await store.get(key);
  } catch (error) {
    if (isNotFound(error)) return notFound();
    throw error;
  }
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      ...BASE_HEADERS,
      'Content-Type': contentType,
      'Content-Length': String(bytes.byteLength),
      'Cache-Control': IMMUTABLE_CACHE,
    },
  });
}

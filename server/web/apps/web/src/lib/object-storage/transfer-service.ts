import type { EnvSource } from '@/lib/config/env';
import {
  pipeRequestBodyToSink,
  RequestBodyLengthMismatchError,
  RequestBodyTimeoutError,
} from '@/lib/uploads/request-body-limit';
import { resolveStorageBackend } from '@/lib/config/storage-settings';
import { isNotFound } from './errors';
import { getObjectStore } from './index';
import { isValidObjectKey } from './keys';
import { isRelayTransferKey } from './transfer-key-policy';
import {
  verifyTransferToken,
  type DownloadTransfer,
  type UploadTransfer,
} from './transfer-token';

const TRANSFER_TOTAL_TIMEOUT_MS = 60 * 60_000;

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
} as const;

function empty(status: number): Response {
  return new Response(null, { status, headers: NO_STORE_HEADERS });
}

function notFound(): Response {
  return empty(404);
}

function isRelayBackend(env: EnvSource): boolean {
  try {
    return resolveStorageBackend(env) !== 'gcs';
  } catch {
    return false;
  }
}

function transferFor(
  request: Request,
  op: 'put' | 'get',
  env: EnvSource,
): UploadTransfer | DownloadTransfer | null {
  if (!isRelayBackend(env)) return null;
  const token = new URL(request.url).searchParams.get('token');
  if (token === null || token === '') return null;
  const payload = verifyTransferToken(token, env);
  if (payload === null || payload.op !== op) return null;
  if (!isValidObjectKey(payload.key)) return null;
  if (!isRelayTransferKey(payload.store, payload.op, payload.key)) return null;
  return payload;
}

function mediaType(value: string | null): string | null {
  if (value === null) return null;
  const base = value.split(';')[0]?.trim().toLowerCase() ?? '';
  return base === '' ? null : base;
}

function matchesSignedRequest(
  request: Request,
  transfer: UploadTransfer,
): boolean {
  if (request.headers.get('content-length')?.trim() !== transfer.length) {
    return false;
  }
  if (
    transfer.contentType !== undefined &&
    mediaType(request.headers.get('content-type')) !==
      mediaType(transfer.contentType)
  ) {
    return false;
  }
  return Object.entries(transfer.headers).every(
    ([name, value]) => request.headers.get(name) === value,
  );
}

export async function handleStorageTransferPut(
  request: Request,
  env: EnvSource = process.env,
): Promise<Response> {
  const payload = transferFor(request, 'put', env);
  if (payload === null || payload.op !== 'put') return notFound();
  if (!matchesSignedRequest(request, payload)) return empty(400);

  const store = await getObjectStore(payload.store, env);
  const sink = await store.createWriteStream(payload.key, {
    contentType: payload.contentType ?? 'application/octet-stream',
    metadata: payload.metadata,
  });
  try {
    await pipeRequestBodyToSink(request, sink, BigInt(payload.length), {
      totalTimeoutMs: TRANSFER_TOTAL_TIMEOUT_MS,
    });
  } catch (error) {
    if (error instanceof RequestBodyLengthMismatchError) return empty(400);
    if (error instanceof RequestBodyTimeoutError) return empty(408);
    throw error;
  }
  return empty(200);
}

export async function handleStorageTransferGet(
  request: Request,
  env: EnvSource = process.env,
): Promise<Response> {
  const payload = transferFor(request, 'get', env);
  if (payload === null || payload.op !== 'get') return notFound();

  const store = await getObjectStore(payload.store, env);
  let sizeBytes: number;
  let source: Awaited<ReturnType<typeof store.createReadStream>>;
  try {
    sizeBytes = (await store.head(payload.key)).sizeBytes;
    source = await store.createReadStream(payload.key);
  } catch (error) {
    if (isNotFound(error)) return notFound();
    throw error;
  }
  const abort = (): void => {
    source.destroy();
  };
  request.signal.addEventListener('abort', abort, { once: true });
  source.once('close', () =>
    request.signal.removeEventListener('abort', abort),
  );

  const iterator = source[Symbol.asyncIterator]();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await iterator.next();
        if (next.done === true) {
          controller.close();
          return;
        }
        const chunk: unknown = next.value;
        if (!(chunk instanceof Uint8Array)) {
          throw new TypeError('Object stream returned non-binary data');
        }
        controller.enqueue(chunk);
      } catch (error) {
        controller.error(error);
      }
    },
    cancel() {
      source.destroy();
    },
  });

  return new Response(body, {
    status: 200,
    headers: {
      'Content-Length': String(sizeBytes),
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': payload.disposition,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

import {
  WorkerArtifactDownloadOpenResultSchema,
  WorkerArtifactSchema,
  WorkerArtifactUploadOpenResultSchema,
  WorkerArtifactUploadWriteResultSchema,
  type CanopyErrorPayload,
  type CanopyWorkspaceScope,
  type WorkerArtifact,
} from '@canopy/protocol/canopy-core';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';

export type WebCoreArtifactFailure = (
  status: number,
  error: CanopyErrorPayload,
) => Error;

const STATUS_BY_KIND: Readonly<Record<string, number>> = {
  invalid_argument: 400,
  unauthenticated: 401,
  permission_denied: 403,
  not_found: 404,
  capability_unavailable: 404,
  conflict: 409,
  failed_precondition: 409,
  resource_exhausted: 429,
  unavailable: 503,
  deadline_exceeded: 504,
};

export function routeStatus(error: CanopyErrorPayload): number {
  if (error.code?.endsWith('.tooLarge')) return 413;
  if (error.code?.endsWith('.unsupportedType')) return 415;
  return STATUS_BY_KIND[error.kind] ?? 500;
}

export function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener('abort', () => reject(signal.reason), {
      once: true,
    });
  });
}

export async function requestArtifactOverWebCore(
  connection: WebCoreConnection,
  method: string,
  params: Record<string, unknown>,
  fail: WebCoreArtifactFailure,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  const request = connection.invoker.request(method, params);
  const reply = await (signal === undefined
    ? request
    : Promise.race([request, aborted(signal)]));
  if (!reply.ok) throw fail(routeStatus(reply.error), reply.error);
  return reply.value;
}

function base64(bytes: Uint8Array): string {
  let binary = '';
  for (let at = 0; at < bytes.byteLength; at += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}

export async function uploadArtifactOverWebCore(
  connection: WebCoreConnection,
  args: {
    readonly artifactId: string;
    readonly scope: CanopyWorkspaceScope;
    readonly file: File;
    readonly idempotencyKey: string;
    readonly expectedVersionId?: string;
    readonly signal?: AbortSignal;
  },
  fail: WebCoreArtifactFailure,
): Promise<WorkerArtifact> {
  const bytes = new Uint8Array(await args.file.arrayBuffer());
  const sha256 = Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
    (byte) => byte.toString(16).padStart(2, '0'),
  ).join('');
  args.signal?.throwIfAborted();
  const opened = WorkerArtifactUploadOpenResultSchema.parse(
    await requestArtifactOverWebCore(
      connection,
      'worker.artifact.upload.open',
      {
        artifactId: args.artifactId,
        scope: args.scope,
        name: args.file.name,
        mediaType: args.file.type,
        sizeBytes: bytes.byteLength,
        sha256,
        ...(args.expectedVersionId === undefined
          ? {}
          : { expectedVersionId: args.expectedVersionId }),
        _meta: { idempotencyKey: args.idempotencyKey },
      },
      fail,
      args.signal,
    ),
  );
  let offset = opened.nextOffset;
  while (offset < bytes.byteLength) {
    args.signal?.throwIfAborted();
    offset = WorkerArtifactUploadWriteResultSchema.parse(
      await requestArtifactOverWebCore(
        connection,
        'worker.artifact.upload.write',
        {
          scope: args.scope,
          uploadId: opened.uploadId,
          offset,
          data: base64(bytes.subarray(offset, offset + opened.chunkSizeBytes)),
        },
        fail,
        args.signal,
      ),
    ).nextOffset;
  }
  args.signal?.throwIfAborted();
  return WorkerArtifactSchema.parse(
    await requestArtifactOverWebCore(
      connection,
      'worker.artifact.upload.commit',
      {
        scope: args.scope,
        uploadId: opened.uploadId,
        finalSizeBytes: bytes.byteLength,
        sha256,
      },
      fail,
      undefined,
    ),
  );
}

export async function openArtifactDownloadOverWebCore(
  connection: WebCoreConnection,
  artifactId: string,
  scope: CanopyWorkspaceScope,
  fail: WebCoreArtifactFailure,
  signal?: AbortSignal,
): Promise<string> {
  return WorkerArtifactDownloadOpenResultSchema.parse(
    await requestArtifactOverWebCore(
      connection,
      'worker.artifact.download.open',
      { artifactId, scope },
      fail,
      signal,
    ),
  ).contentPath;
}

export async function deleteArtifactOverWebCore(
  connection: WebCoreConnection,
  artifactId: string,
  scope: CanopyWorkspaceScope,
  fail: WebCoreArtifactFailure,
  signal?: AbortSignal,
): Promise<void> {
  await requestArtifactOverWebCore(
    connection,
    'worker.artifact.delete',
    { artifactId, scope },
    fail,
    signal,
  );
}

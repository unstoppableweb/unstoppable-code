// ---------------------------------------------------------------------------
// Cloud chat attachments and workspace files over the web core (CAN-6108).
//
// With `canopy-web-core-client` on, the browser uploads and deletes them
// through `worker.artifact.*` on its connection instead of their `/api/cloud`
// routes: it hashes the file, opens the upload, writes it in chunks, then
// commits. Downloads and previews take each artifact's content route from
// `worker.artifact.download.open`. A refusal reaches the caller as the status
// its route would have answered, so every existing copy mapping still reads it.
// ---------------------------------------------------------------------------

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

/** Builds the caller's own error from the route's status and the refusal. */
export type WebCoreArtifactFailure = (
  status: number,
  error: CanopyErrorPayload,
) => Error;

const STATUS_BY_KIND: Readonly<Record<string, number>> = {
  invalid_argument: 400,
  unauthenticated: 401,
  permission_denied: 403,
  not_found: 404,
  // The routes answer 404 while the kind is turned off.
  capability_unavailable: 404,
  conflict: 409,
  failed_precondition: 409,
  resource_exhausted: 429,
  unavailable: 503,
  deadline_exceeded: 504,
};

/** The status the REST route answers for the same refusal. */
export function routeStatus(error: CanopyErrorPayload): number {
  if (error.code?.endsWith('.tooLarge')) return 413;
  if (error.code?.endsWith('.unsupportedType')) return 415;
  return STATUS_BY_KIND[error.kind] ?? 500;
}

/** Rejects once `signal` aborts; the invoker itself takes no signal. */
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
  // An abort settles the call at once, so the caller frees its upload slot.
  const reply = await (signal === undefined
    ? request
    : Promise.race([request, aborted(signal)]));
  if (!reply.ok) throw fail(routeStatus(reply.error), reply.error);
  return reply.value;
}

function base64(bytes: Uint8Array): string {
  let binary = '';
  // Bounded pieces: one spread of megabytes overflows the call stack.
  for (let at = 0; at < bytes.byteLength; at += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}

/** Uploads `file` as `artifactId`, answering the stored artifact. */
export async function uploadArtifactOverWebCore(
  connection: WebCoreConnection,
  args: {
    readonly artifactId: string;
    readonly scope: CanopyWorkspaceScope;
    readonly file: File;
    /** The open's key: a retry with the same key resumes the same upload. */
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
  // Not raced: commit can't be recalled once sent, so an abort still
  // answers the stored artifact, which the caller's abort path deletes.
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

/** The content route of `artifactId`, after `/api` (see `backendApiUrl`). */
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

/** Deletes `artifactId`. */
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

import { lstat, open, realpath } from 'node:fs/promises';
import { basename } from 'node:path';
import type {
  WorkerFilesystemDocumentBytesReadParams,
  WorkerFilesystemDocumentBytesReadResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';
import {
  openContainedRegularFile,
  resolveFilesystemRootRelativePath,
  type FilesystemFileReadIo,
} from './file-reader';
import type { FilesystemRoot } from './root-catalog';
import {
  readFilesystemScopeSnapshot,
  withVerifiedFilesystemCatalog,
} from './scope-queries';
import {
  filesystemScopeError,
  type FilesystemScopeDependencies,
} from './scope-reader';

export type FilesystemDocumentBytesFailure =
  | 'notFound'
  | 'outsideRoots'
  | 'notRegularFile'
  | 'invalidState'
  | 'tooLarge'
  | 'versionConflict';

const FAILURES: Readonly<
  Record<
    FilesystemDocumentBytesFailure,
    { kind: CanopyOperationError['payload']['kind']; message: string }
  >
> = {
  notFound: { kind: 'not_found', message: 'The file does not exist.' },
  outsideRoots: {
    kind: 'not_found',
    message: 'Cannot read file outside the target project roots',
  },
  notRegularFile: {
    kind: 'failed_precondition',
    message: 'Document preview requires a regular file',
  },
  invalidState: {
    kind: 'failed_precondition',
    message: 'Cannot read a file that changed while being validated',
  },
  tooLarge: {
    kind: 'resource_exhausted',
    message: 'The document exceeds the preview size limit.',
  },
  versionConflict: {
    kind: 'conflict',
    message: 'The file changed while its bytes were being read.',
  },
};

export function filesystemDocumentBytesError(
  reason: FilesystemDocumentBytesFailure,
  options?: {
    readonly details?: Record<string, number | string | boolean>;
    readonly runtimeCause?: unknown;
  },
): CanopyOperationError {
  const failure = FAILURES[reason];
  return new CanopyOperationError(
    {
      kind: failure.kind,
      code: `worker.filesystem.documentBytes.${reason}`,
      message: failure.message,
      ...(options?.details && { details: options.details }),
      retry: { kind: 'never' },
    },
    options?.runtimeCause ?? new Error(failure.message),
  );
}

const NODE_IO: FilesystemFileReadIo = {
  realpath: (path) => realpath(path),
  lstat: (path) => lstat(path),
  open: (path, flags) => open(path, flags),
};

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;
}

function isMissing(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

const FILE_TO_DOCUMENT_BYTES_REASON: Readonly<
  Record<string, FilesystemDocumentBytesFailure>
> = {
  'worker.filesystem.file.notFound': 'notFound',
  'worker.filesystem.file.outsideRoots': 'outsideRoots',
  'worker.filesystem.file.notRegularFile': 'notRegularFile',
  'worker.filesystem.file.invalidState': 'invalidState',
  'worker.filesystem.file.tooLarge': 'tooLarge',
};

function mapReadFailure(error: unknown): unknown {
  if (error instanceof CanopyOperationError) {
    const mapped =
      error.payload.code !== undefined
        ? FILE_TO_DOCUMENT_BYTES_REASON[error.payload.code]
        : undefined;
    if (mapped) {
      return filesystemDocumentBytesError(mapped, {
        runtimeCause: error.runtimeCause ?? error,
      });
    }
    return error;
  }
  return isMissing(error)
    ? filesystemDocumentBytesError('notFound', { runtimeCause: error })
    : error;
}

export interface FilesystemDocumentBytesChunkInput {
  readonly roots: readonly Pick<FilesystemRoot, 'id' | 'absolutePath'>[];
  readonly fileRootId: string;
  readonly relativePath: string;
  readonly offset: number;
  readonly maxChunkBytes: number;
  readonly maxFileBytes: number;
  readonly expectedVersion?: string;
  readonly io?: FilesystemFileReadIo;
}

export interface FilesystemDocumentBytesChunk {
  readonly result: WorkerFilesystemDocumentBytesReadResult;
  readonly modifiedAtMs: number;
  readonly canonicalPath: string;
}

/**
 * Reads one bounded byte chunk of a contained regular file with the same
 * realpath containment and handle identity checks as `readFilesystemFile`.
 */
export async function readFilesystemDocumentBytesChunk(
  input: FilesystemDocumentBytesChunkInput,
): Promise<FilesystemDocumentBytesChunk> {
  const io = input.io ?? NODE_IO;
  let candidate: string;
  try {
    candidate = resolveFilesystemRootRelativePath(
      input.roots,
      input.fileRootId,
      input.relativePath,
    );
  } catch (error) {
    throw mapReadFailure(error);
  }
  let opened: Awaited<ReturnType<typeof openContainedRegularFile>>;
  try {
    opened = await openContainedRegularFile(candidate, input.roots, io);
  } catch (error) {
    throw mapReadFailure(error);
  }
  const { canonical, handle, stats } = opened;
  try {
    if (stats.size > input.maxFileBytes) {
      throw filesystemDocumentBytesError('tooLarge', {
        details: { sizeBytes: stats.size, maxBytes: input.maxFileBytes },
      });
    }
    const version = `${stats.size}:${Math.round(stats.mtimeMs)}`;
    if (
      input.expectedVersion !== undefined &&
      version !== input.expectedVersion
    ) {
      throw filesystemDocumentBytesError('versionConflict');
    }
    if (input.offset > stats.size) {
      throw filesystemDocumentBytesError(
        input.expectedVersion !== undefined
          ? 'versionConflict'
          : 'invalidState',
      );
    }
    const remaining = stats.size - input.offset;
    const toRead = Math.min(input.maxChunkBytes, remaining);
    const buffer = Buffer.allocUnsafe(toRead);
    let total = 0;
    while (total < toRead) {
      const { bytesRead } = await handle.read(
        buffer,
        total,
        toRead - total,
        input.offset + total,
      );
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    const endPosition = input.offset + total;
    // A short read before the fstat size means the file shrank mid-read.
    if (total < toRead) {
      throw filesystemDocumentBytesError('versionConflict');
    }
    let eof = false;
    if (endPosition === stats.size) {
      // Probe one extra byte at EOF so a file that grew past fstat (and
      // especially past maxFileBytes) is detected instead of truncated.
      const probe = Buffer.allocUnsafe(1);
      const { bytesRead: extraBytes } = await handle.read(
        probe,
        0,
        1,
        endPosition,
      );
      if (extraBytes > 0) {
        if (endPosition + extraBytes > input.maxFileBytes) {
          throw filesystemDocumentBytesError('tooLarge', {
            details: {
              sizeBytes: endPosition + extraBytes,
              maxBytes: input.maxFileBytes,
            },
          });
        }
        throw filesystemDocumentBytesError('versionConflict');
      }
      eof = true;
    }
    const chunk = buffer.subarray(0, total);
    return {
      result: {
        fileRootId: input.fileRootId,
        relativePath: input.relativePath,
        name: basename(canonical),
        data: chunk.toString('base64'),
        offset: input.offset,
        bytesRead: total,
        sizeBytes: stats.size,
        eof,
        modifiedAt: new Date(stats.mtimeMs).toISOString(),
        version,
      },
      modifiedAtMs: stats.mtimeMs,
      canonicalPath: canonical,
    };
  } catch (error) {
    throw mapReadFailure(error);
  } finally {
    await handle.close();
  }
}

export interface FilesystemScopeDocumentBytesOptions {
  readonly maxResultBytes?: number;
  readonly io?: FilesystemFileReadIo;
}

/**
 * `worker.filesystem.documentBytes.read` over the trusted scope catalog:
 * runs between two catalog resolutions and enforces the framed result budget.
 */
export async function readFilesystemScopeDocumentBytes(
  params: WorkerFilesystemDocumentBytesReadParams,
  dependencies: FilesystemScopeDependencies,
  options: FilesystemScopeDocumentBytesOptions = {},
): Promise<WorkerFilesystemDocumentBytesReadResult> {
  const initial = await readFilesystemScopeSnapshot(
    params.scope,
    dependencies,
    'documentBytes',
  );
  if (
    params.catalogRevision !== undefined &&
    params.catalogRevision !== initial.catalogRevision
  )
    throw filesystemScopeError('documentBytes', 'revisionConflict');
  const result = await withVerifiedFilesystemCatalog(
    params.scope,
    initial.catalogRevision,
    dependencies,
    'documentBytes',
    async (catalog) => {
      const read = await readFilesystemDocumentBytesChunk({
        roots: catalog.roots,
        fileRootId: params.fileRootId,
        relativePath: params.relativePath,
        offset: params.offset,
        maxChunkBytes: params.maxChunkBytes,
        maxFileBytes: params.maxFileBytes,
        ...(params.expectedVersion !== undefined && {
          expectedVersion: params.expectedVersion,
        }),
        ...(options.io && { io: options.io }),
      });
      return { ...read.result, catalogRevision: initial.catalogRevision };
    },
  );
  if (
    options.maxResultBytes !== undefined &&
    Buffer.byteLength(JSON.stringify(result), 'utf8') > options.maxResultBytes
  ) {
    throw filesystemDocumentBytesError('tooLarge', {
      details: {
        sizeBytes: result.sizeBytes,
        maxBytes: params.maxFileBytes,
      },
    });
  }
  return result;
}

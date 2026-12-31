import {
  WorkerFilesystemRootsListResultSchema,
  WorkerFilesystemDirectoryListResultSchema,
  WorkerFilesystemFileReadResultSchema,
  WorkerFilesystemFileWriteResultSchema,
  WorkerFilesystemLinkResolveResultSchema,
  WorkerFilesystemSearchResultSchema,
  type CanopyErrorPayload,
  type WorkerFilesystemSearchPurpose,
} from '@canopy/protocol/canopy-core';
import {
  CLOUD_SESSION_WAKE_HEADER,
  CLOUD_SESSION_WAKE_HEADER_VALUE,
  isCloudSandboxNotAwakeCode,
  type CloudSessionFileContent,
  type CloudSessionFileListing,
  type CloudSessionFileWriteResult,
  type CloudSessionPathMutationResult,
} from '@canopy/protocol/cloud-session';
import {
  classifyFileLinkRefusal,
  withFileLinkFailure,
} from '@canopy/ui-app/file-link-status';
import { clientCloudErrorCode } from '@/lib/cloud-client/transport/send-error';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';
import { GENERIC_FAILURE_MESSAGE } from '@/components/chat/cloud-request-error';
import { CloudFileRequestError } from './cloud-file-errors';

const ROOT = 'workspace';

const ROOTS_LIST_TIMEOUT_MS = 10_000;

const READ_LIMIT_BYTES = 1_048_576;

const WAKE_PROOF = {
  [CLOUD_SESSION_WAKE_HEADER]: CLOUD_SESSION_WAKE_HEADER_VALUE,
};

const STATUS_BY_KIND: Readonly<Record<string, number>> = {
  invalid_argument: 400,
  unauthenticated: 401,
  permission_denied: 403,
  not_found: 404,
  already_exists: 409,
  conflict: 409,
  failed_precondition: 409,
  resource_exhausted: 429,
  cancelled: 499,
  internal: 500,
  capability_unavailable: 501,
  unavailable: 503,
  deadline_exceeded: 504,
};

export type CloudFileOp =
  | { readonly op: 'create'; readonly path: string }
  | { readonly op: 'mkdir'; readonly path: string; readonly recursive: true }
  | {
      readonly op: 'rename';
      readonly fromPath: string;
      readonly toPath: string;
    }
  | {
      readonly op: 'delete';
      readonly path: string;
      readonly recursive: boolean;
    };

const EXISTS_CODE: Readonly<Partial<Record<CloudFileOp['op'], string>>> = {
  create: 'FILE_CONFLICT',
  mkdir: 'PATH_EXISTS',
  rename: 'DESTINATION_EXISTS',
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function cloudFileErrorFromWebCore(
  payload: CanopyErrorPayload,
  existsCode = 'FILE_CONFLICT',
): CloudFileRequestError {
  const details = isRecord(payload.details) ? payload.details : undefined;
  const coded =
    payload.code !== undefined || typeof details?.cloudCode === 'string';
  const copy = (authored: boolean): string =>
    authored ? payload.message : GENERIC_FAILURE_MESSAGE;
  if (details?.reason === 'sandbox_sleeping')
    return new CloudFileRequestError(
      409,
      isCloudSandboxNotAwakeCode(details.cloudCode)
        ? details.cloudCode
        : 'SANDBOX_NOT_READY',
      { wakeAllowed: details.wakeAllowed === true },
      copy(coded),
    );
  if (details?.reason === 'insufficient_credits')
    return new CloudFileRequestError(
      402,
      typeof details.cloudCode === 'string'
        ? clientCloudErrorCode(details.cloudCode)
        : 'INSUFFICIENT_CREDITS',
      undefined,
      copy(coded),
    );
  const code =
    payload.code === 'worker.filesystem.file.revisionConflict'
      ? 'FILE_CONFLICT'
      : payload.kind === 'not_found'
        ? 'FILE_NOT_FOUND'
        : payload.kind === 'already_exists'
          ? existsCode
          : payload.code;
  return new CloudFileRequestError(
    STATUS_BY_KIND[payload.kind] ?? 500,
    code,
    payload.details,
    copy(coded || code !== undefined),
  );
}

async function fileRequest(
  connection: WebCoreConnection,
  method: string,
  params: Record<string, unknown>,
  {
    wake = false,
    existsCode,
  }: { wake?: boolean; existsCode?: string | undefined } = {},
): Promise<unknown> {
  const reply = await connection.invoker.request(
    method,
    params,
    wake ? { headers: WAKE_PROOF } : {},
  );
  if (!reply.ok) throw cloudFileErrorFromWebCore(reply.error, existsCode);
  return reply.value;
}

const keyed = (): { _meta: { idempotencyKey: string } } => ({
  _meta: { idempotencyKey: crypto.randomUUID() },
});

export async function listCloudFileRootsOverWebCore(
  connection: WebCoreConnection,
  chatId: string,
): Promise<
  readonly { fileRootId: string; name: string; mountPath: string }[] | null
> {
  const { roots } = WorkerFilesystemRootsListResultSchema.parse(
    await fileRequest(connection, 'worker.filesystem.roots.list', {
      scope: { chatId },
      _meta: {
        deadlineAt: new Date(Date.now() + ROOTS_LIST_TIMEOUT_MS).toISOString(),
      },
    }),
  );
  const listed = roots.flatMap(({ fileRootId, name, mountPath }) =>
    mountPath === undefined ? [] : [{ fileRootId, name, mountPath }],
  );
  return listed.length === roots.length && listed.length > 0 ? listed : null;
}

export async function resolveCloudFileLinkOverWebCore(
  connection: WebCoreConnection,
  chatId: string,
  href: string,
): Promise<{ fileRootId: string; relativePath: string } | null> {
  const reply = await connection.invoker.request(
    'worker.filesystem.link.resolve',
    { scope: { chatId }, mode: 'transcript', href },
    {},
  );
  if (!reply.ok) {
    const failure = classifyFileLinkRefusal(reply.error);
    if (failure.kind === 'refused') return null;
    if (failure.kind === 'missing')
      throw withFileLinkFailure(new Error(reply.error.message), failure);
    const error = cloudFileErrorFromWebCore(reply.error);
    throw failure.kind === 'not-awake'
      ? withFileLinkFailure(error, failure)
      : error;
  }
  const { fileRootId, relativePath } =
    WorkerFilesystemLinkResolveResultSchema.parse(reply.value);
  return { fileRootId, relativePath };
}

const SEARCH_PAGE_LIMIT = 1_000;
const SEARCH_READ_LIMIT = 25_000;

export async function searchCloudFilesOverWebCore(
  connection: WebCoreConnection,
  chatId: string,
  query: string,
  limit: number,
  fileRootId: string = ROOT,
  keep?: (path: string) => boolean,
  purpose: WorkerFilesystemSearchPurpose = 'mentions',
): Promise<{ paths: string[]; truncated: boolean }> {
  const paths: string[] = [];
  let cursor: string | null = null;
  let read = 0;
  for (;;) {
    const request = fileRequest(connection, 'worker.filesystem.search', {
      scope: { chatId },
      fileRootId,
      query,
      mode: 'name',
      purpose,
      limit: keep === undefined ? limit - paths.length : SEARCH_PAGE_LIMIT,
      ...(cursor === null ? {} : { cursor }),
    });
    const page = WorkerFilesystemSearchResultSchema.parse(
      await (cursor === null
        ? request
        : request.catch((error: unknown) => {
            throw new Error('The file search failed after its first page.', {
              cause: error,
            });
          })),
    );
    for (const match of page.matches)
      if (match.kind === 'file' && (keep === undefined || keep(match.path)))
        paths.push(match.path);
    read += page.matches.length;
    const more = page.truncated || page.nextCursor !== null;
    if (paths.length >= limit)
      return {
        paths: paths.slice(0, limit),
        truncated: paths.length > limit || more,
      };
    if (page.nextCursor === null || read >= SEARCH_READ_LIMIT)
      return { paths, truncated: more };
    cursor = page.nextCursor;
  }
}

export async function listCloudFilesOverWebCore(
  connection: WebCoreConnection,
  chatId: string,
  relativeDir: string,
  wake: boolean,
  fileRootId: string = ROOT,
): Promise<CloudSessionFileListing> {
  const listing = WorkerFilesystemDirectoryListResultSchema.parse(
    await fileRequest(
      connection,
      'worker.filesystem.directory.list',
      {
        scope: { chatId },
        fileRootId,
        relativePath: relativeDir,
        ...(wake ? { wake } : {}),
      },
      { wake },
    ),
  );
  return {
    path: relativeDir === '' ? '.' : relativeDir,
    entries: listing.entries.flatMap((entry) =>
      entry.isSymlink
        ? []
        : [
            {
              name: entry.name,
              path: entry.relativePath,
              type: entry.kind,
              size:
                typeof entry.sizeBytes === 'number' ? entry.sizeBytes : null,
              mtimeMs:
                typeof entry.modifiedAt === 'string'
                  ? Date.parse(entry.modifiedAt)
                  : 0,
            },
          ],
    ),
    truncated: listing.truncated === true,
  };
}

export async function readCloudFileOverWebCore(
  connection: WebCoreConnection,
  chatId: string,
  relativePath: string,
  fileRootId: string = ROOT,
): Promise<CloudSessionFileContent> {
  const read = WorkerFilesystemFileReadResultSchema.parse(
    await fileRequest(connection, 'worker.filesystem.file.read', {
      scope: { chatId },
      fileRootId,
      relativePath,
      maxBytes: READ_LIMIT_BYTES,
    }),
  );
  return {
    path: read.relativePath,
    content: read.content,
    encoding: read.encoding,
    size: read.sizeBytes,
    mtimeMs: versionMtimeMs(read),
    truncated: read.truncated,
    binary: read.contentKind === 'unsupported' || read.contentKind === 'image',
  };
}

function versionMtimeMs(result: {
  readonly version: string;
  readonly modifiedAt: string;
}): number {
  const mtimeMs = Number(result.version.split(':')[1]);
  return Number.isSafeInteger(mtimeMs)
    ? mtimeMs
    : Date.parse(result.modifiedAt);
}

export async function saveCloudFileOverWebCore(
  connection: WebCoreConnection,
  chatId: string,
  relativePath: string,
  content: string,
  expectedVersion: string | undefined,
  fileRootId: string = ROOT,
): Promise<CloudSessionFileWriteResult> {
  if (expectedVersion === undefined)
    throw new Error('cloud: a save needs the version it read');
  const written = WorkerFilesystemFileWriteResultSchema.parse(
    await fileRequest(connection, 'worker.filesystem.file.write', {
      scope: { chatId },
      fileRootId,
      relativePath,
      content,
      createOnly: false,
      expectedVersion,
      ...keyed(),
    }),
  );
  return {
    path: written.relativePath,
    size: written.sizeBytes,
    mtimeMs: versionMtimeMs(written),
    created: false,
  };
}

function opRequest(
  chatId: string,
  op: CloudFileOp,
  fileRootId: string,
): { readonly method: string; readonly params: Record<string, unknown> } {
  const base = { scope: { chatId }, wake: true, ...keyed() };
  switch (op.op) {
    case 'create':
      return {
        method: 'worker.filesystem.file.write',
        params: {
          ...base,
          fileRootId,
          relativePath: op.path,
          content: '',
          createOnly: true,
        },
      };
    case 'mkdir':
      return {
        method: 'worker.filesystem.directory.create',
        params: {
          ...base,
          fileRootId,
          relativePath: op.path,
          createParents: true,
          expectedAbsent: true,
        },
      };
    case 'rename':
      return {
        method: 'worker.filesystem.entry.move',
        params: {
          ...base,
          sourceFileRootId: fileRootId,
          destinationFileRootId: fileRootId,
          fromRelativePath: op.fromPath,
          toRelativePath: op.toPath,
          expectedSourceVersion: null,
          expectedDestinationAbsent: true,
          conflictPolicy: 'error',
        },
      };
    case 'delete':
      return {
        method: 'worker.filesystem.entry.delete',
        params: {
          ...base,
          fileRootId,
          relativePath: op.path,
          expectedVersion: null,
          recursive: op.recursive,
          disposition: 'permanent',
        },
      };
  }
}

export async function cloudFileOpOverWebCore(
  connection: WebCoreConnection,
  chatId: string,
  op: CloudFileOp,
  fileRootId: string = ROOT,
): Promise<CloudSessionPathMutationResult> {
  const { method, params } = opRequest(chatId, op, fileRootId);
  const value = await fileRequest(connection, method, params, {
    wake: true,
    existsCode: EXISTS_CODE[op.op],
  }).catch(async (error: unknown) => {
    if (
      op.op !== 'mkdir' ||
      !(error instanceof CloudFileRequestError) ||
      error.code !== 'PATH_EXISTS'
    )
      throw error;
    const slash = op.path.lastIndexOf('/');
    const listing = WorkerFilesystemDirectoryListResultSchema.safeParse(
      await fileRequest(connection, 'worker.filesystem.directory.list', {
        scope: { chatId },
        fileRootId,
        relativePath: slash === -1 ? '' : op.path.slice(0, slash),
      }).catch(() => null),
    );
    if (
      !listing.success ||
      !listing.data.entries.some(
        (entry) =>
          entry.relativePath === op.path &&
          entry.kind === 'directory' &&
          !entry.isSymlink,
      )
    )
      throw error;
    return null;
  });
  switch (op.op) {
    case 'create':
      return {
        path: op.path,
        kind: 'create',
        mtimeMs: Date.parse(
          WorkerFilesystemFileWriteResultSchema.parse(value).modifiedAt,
        ),
      };
    case 'rename':
      return { path: op.toPath, kind: 'rename', fromPath: op.fromPath };
    case 'mkdir':
    case 'delete':
      return { path: op.path, kind: op.op };
  }
}

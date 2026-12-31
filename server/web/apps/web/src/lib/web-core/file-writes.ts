import 'server-only';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import {
  WORKER_FILESYSTEM_ENTRY_INSTRUCTION_DEFINITIONS,
  WORKER_FILESYSTEM_WRITE_INSTRUCTION_DEFINITIONS,
  composeCanopyInstructionRegistries,
  type CanopyWorkspaceScope,
  type WorkerFilesystemDirectoryCreateParams,
  type WorkerFilesystemDirectoryCreateResult,
  type WorkerFilesystemEntryDeleteParams,
  type WorkerFilesystemEntryDeleteResult,
  type WorkerFilesystemEntryMoveParams,
  type WorkerFilesystemEntryMoveResult,
  type WorkerFilesystemFileWriteParams,
  type WorkerFilesystemFileWriteResult,
} from '@canopy/protocol/canopy-core';
import { isCloudSandboxNotAwakeCode } from '@canopy/protocol/cloud-session';
import { isSafePortableRelativePath } from '@canopy/protocol/safe-relative-path';
import type { z, ZodType } from 'zod';
import type { CoreFacade } from '@/lib/agentic-core/core-facade';
import type {
  CloudSessionFailure,
  CloudSessionResult,
} from '@/lib/cloud/cloud-session-sandbox-access';
import type { WebCoreSession } from '@/lib/web-core/connections';
import {
  corePath,
  fileRoot,
  readChatFileRoots,
  touchesExcludedRoot,
} from '@/lib/web-core/files';
import {
  defineWebCoreOperation,
  refuse,
  sandboxSleeping,
  unservedScope,
  wakeUnfunded,
  type WebCoreDomainOperation,
  type WebCoreError,
} from '@/lib/web-core/operations';
import { requireWakeProof } from '@/lib/web-core/wake-proof';

const MAX_WRITE_BYTES = 3 * 1024 * 1024;

const DEFS = composeCanopyInstructionRegistries(
  WORKER_FILESYSTEM_WRITE_INSTRUCTION_DEFINITIONS,
  WORKER_FILESYSTEM_ENTRY_INSTRUCTION_DEFINITIONS,
);

type Namespace =
  | 'worker.filesystem.file'
  | 'worker.filesystem.directory'
  | 'worker.filesystem.entry';

export interface WebCoreSandboxPath {
  readonly fileRootId: string;
  readonly path: string;
}

export type WebCoreSandboxMutation = {
  readonly deadlineAt?: string;
  readonly wake?: boolean;
} & (
  | ({
      readonly op: 'write';
      readonly contentBase64: string;
      readonly expectedSize?: number;
      readonly expectedMtimeMs?: number;
    } & WebCoreSandboxPath)
  | ({
      readonly op: 'mkdir';
      readonly createParents: boolean;
    } & WebCoreSandboxPath)
  | ({
      readonly op: 'delete';
      readonly recursive: boolean;
      readonly expectedSize?: number;
      readonly expectedMtimeMs?: number;
    } & WebCoreSandboxPath)
  | {
      readonly op: 'move';
      readonly from: WebCoreSandboxPath;
      readonly to: WebCoreSandboxPath;
      readonly expectedSize?: number;
      readonly expectedMtimeMs?: number;
    }
);

export type WebCoreSandboxMutationOutcome =
  | {
      readonly kind: 'write';
      readonly size: number;
      readonly mtimeMs: number;
      readonly created: boolean;
    }
  | {
      readonly kind: 'mkdir';
      readonly mtimeMs: number;
      readonly createdParentPaths: readonly string[];
    }
  | { readonly kind: 'delete' }
  | {
      readonly kind: 'move';
      readonly size: number | null;
      readonly mtimeMs: number;
    };

export interface WebCoreSandboxWrites {
  mutate(
    userId: number,
    chatId: string,
    mutation: WebCoreSandboxMutation,
  ): Promise<CloudSessionResult<WebCoreSandboxMutationOutcome>>;
}

function version(size: number, mtimeMs: number): string {
  return `${size}:${Math.round(mtimeMs)}`;
}

function revisionConflict(namespace: Namespace): WebCoreError {
  return refuse('conflict', 'The file changed since it was read.', {
    code: `${namespace}.revisionConflict`,
    retry: { kind: 'after_refresh', resource: namespace },
  });
}

function expectedVersion(
  namespace: Namespace,
  token: string | null,
): { expectedSize?: number; expectedMtimeMs?: number } {
  if (token === null) return {};
  const match = /^(\d+):(\d+)$/.exec(token);
  const size = Number(match?.[1]);
  const mtimeMs = Number(match?.[2]);
  if (!Number.isSafeInteger(size) || !Number.isSafeInteger(mtimeMs))
    throw revisionConflict(namespace);
  return { expectedSize: size, expectedMtimeMs: mtimeMs };
}

function unsupported(option: string): WebCoreError {
  return refuse(
    'capability_unavailable',
    `The cloud sandbox cannot honour ${option}.`,
    { details: { option } },
  );
}

function scopedChat(
  session: WebCoreSession,
  scope: CanopyWorkspaceScope,
): string {
  const refused = unservedScope(session, scope, ['chatId'], ['chatId']);
  if (refused !== null) throw refused;
  if (scope.chatId === undefined) throw new Error('unservedScope requires it.');
  return scope.chatId;
}

function failed(
  namespace: Namespace,
  failure: CloudSessionFailure,
  createOnly = false,
): never {
  const { error } = failure.body;
  const code = typeof error === 'string' ? undefined : error.code;
  const details = typeof error === 'string' ? undefined : error.details;
  const directory = namespace === 'worker.filesystem.directory';
  if (failure.status === 402 && typeof error !== 'string')
    throw wakeUnfunded(namespace, error, { code: !directory });
  if (isCloudSandboxNotAwakeCode(code))
    throw sandboxSleeping(
      namespace,
      code === 'SANDBOX_STOPPING' ||
        (code === 'SANDBOX_NOT_READY' &&
          typeof details === 'object' &&
          details !== null &&
          Reflect.get(details, 'wakeAllowed') === true),
      { code: !directory, cloudCode: code },
    );
  if (code === 'PATH_OUTSIDE_WORKSPACE')
    throw directory
      ? refuse('invalid_argument', 'The path leaves the workspace.', {
          code: 'worker.filesystem.path.escape',
        })
      : notFound(namespace);
  if (code === 'FILE_CONFLICT')
    throw createOnly
      ? refuse('already_exists', 'The file already exists.')
      : revisionConflict(namespace);
  if (code === 'PATH_EXISTS')
    throw refuse('already_exists', 'The path already exists.', {
      code: 'worker.filesystem.entry.exists',
    });
  if (code === 'DESTINATION_EXISTS')
    throw refuse('already_exists', 'The destination already exists.');
  if (code === 'PATH_TOO_DEEP')
    throw refuse('invalid_argument', 'The path is too deep to create.', {
      code: 'worker.filesystem.path.invalid',
    });
  if (code === 'SYMLINK_READ_NOT_SUPPORTED' && directory)
    throw refuse('invalid_argument', 'The path goes through a symbolic link.', {
      code: 'worker.filesystem.symlink.rejected',
    });
  if (code === 'PARENT_NOT_FOUND')
    throw refuse('not_found', 'The parent directory does not exist.');
  if (code === 'FILE_TOO_LARGE')
    throw refuse('resource_exhausted', 'The file is too large to write.', {
      details: { limitBytes: MAX_WRITE_BYTES },
    });
  if (code === 'PATH_IS_DIRECTORY' || code === 'DIRECTORY_REQUIRES_RECURSIVE')
    throw invalidState(namespace, 'The path is a directory.');
  if (failure.status === 404 || failure.status === 403)
    throw notFound(namespace);
  if (failure.status === 409)
    throw invalidState(namespace, 'The chat sandbox changed.');
  if (code === 'DEADLINE_EXCEEDED')
    throw refuse(
      'deadline_exceeded',
      'The request deadline passed before the write started.',
      { retry: { kind: 'same_idempotency_key' } },
    );
  if (failure.status === 429)
    throw refuse('unavailable', 'The chat sandbox is busy.', {
      retry: { kind: 'same_idempotency_key' },
    });
  if (failure.status >= 500)
    throw refuse('unavailable', 'The write may or may not have applied.', {
      retry: {
        kind: 'after_refresh',
        resource: 'worker.filesystem.directory.list',
      },
    });
  throw refuse(
    'internal',
    `Unexpected cloud files failure (${failure.status}).`,
  );
}

function leavesRoot(relativePath: string): boolean {
  return (
    relativePath === '..' ||
    relativePath.startsWith('../') ||
    posix.isAbsolute(relativePath)
  );
}

function rootExcluded(): WebCoreError {
  return refuse(
    'failed_precondition',
    'The path belongs to another file root; use that root.',
    {
      code: 'worker.filesystem.root.excluded',
      retry: { kind: 'after_refresh', resource: 'filesystem-roots' },
    },
  );
}

function notFound(namespace: Namespace): WebCoreError {
  return namespace === 'worker.filesystem.directory'
    ? refuse('not_found', 'No such file root.', {
        code: 'worker.filesystem.root.notFound',
      })
    : refuse('not_found', 'The chat or path does not exist.', {
        code: `${namespace}.notFound`,
      });
}

function invalidState(namespace: Namespace, message: string): WebCoreError {
  return refuse('failed_precondition', message, {
    ...(namespace === 'worker.filesystem.directory'
      ? {}
      : { code: `${namespace}.invalidState` }),
    retry: { kind: 'after_refresh', resource: namespace },
  });
}

function waking(
  session: WebCoreSession,
  params: { readonly wake?: boolean },
): boolean {
  if (params.wake !== true) return false;
  requireWakeProof(session);
  return true;
}

async function once<Result extends ZodType>(
  session: WebCoreSession,
  name: keyof typeof DEFS,
  definition: { readonly result: Result },
  {
    _meta,
    ...params
  }: {
    readonly _meta: {
      readonly idempotencyKey: string;
      readonly deadlineAt?: string;
    };
  },
  run: () => Promise<z.output<Result>>,
): Promise<z.output<Result>> {
  const { withIdempotency } = await import('@/lib/web-core/idempotency');
  const { deadlineAt } = _meta;
  return withIdempotency(
    session,
    { name, result: definition.result },
    _meta.idempotencyKey,
    params,
    () => {
      if (deadlineAt !== undefined && Date.parse(deadlineAt) <= Date.now())
        throw refuse(
          'deadline_exceeded',
          'The request deadline passed before the write started.',
          { retry: { kind: 'same_idempotency_key' } },
        );
      return run();
    },
  );
}

async function mutated(
  files: WebCoreSandboxWrites,
  session: WebCoreSession,
  chatId: string,
  namespace: Namespace,
  mutation: WebCoreSandboxMutation,
  {
    deadlineAt,
    wake,
  }: { readonly deadlineAt?: string; readonly wake: boolean },
  createOnly = false,
): Promise<WebCoreSandboxMutationOutcome> {
  const result = await files.mutate(session.user.id, chatId, {
    ...mutation,
    ...(deadlineAt === undefined ? {} : { deadlineAt }),
    ...(wake ? { wake } : {}),
  });
  if (!result.ok) failed(namespace, result, createOnly);
  return result.value;
}

async function fileWrite(
  files: WebCoreSandboxWrites,
  session: WebCoreSession,
  params: WorkerFilesystemFileWriteParams,
): Promise<WorkerFilesystemFileWriteResult> {
  const namespace = 'worker.filesystem.file';
  const chatId = scopedChat(session, params.scope);
  const wake = params.createOnly && waking(session, params);
  if (!isSafePortableRelativePath(params.relativePath))
    throw notFound(namespace);
  if (params.executable === true) throw unsupported('executable');
  if (params.sourceArtifactId != null) throw unsupported('sourceArtifactId');
  if (params.content == null)
    throw refuse('invalid_argument', 'A write needs content.');
  const bytes = Buffer.from(params.content, 'utf8');
  if (bytes.length > MAX_WRITE_BYTES)
    throw refuse('resource_exhausted', 'The file is too large to write.', {
      details: { limitBytes: MAX_WRITE_BYTES },
    });
  const expected = params.createOnly
    ? {}
    : expectedVersion(namespace, params.expectedVersion);
  return once(
    session,
    'worker.filesystem.file.write',
    DEFS['worker.filesystem.file.write'],
    params,
    async () => {
      const outcome = await mutated(
        files,
        session,
        chatId,
        namespace,
        {
          op: 'write',
          fileRootId: params.fileRootId,
          path: params.relativePath,
          contentBase64: bytes.toString('base64'),
          ...expected,
        },
        { deadlineAt: params._meta.deadlineAt, wake },
        params.createOnly,
      );
      if (outcome.kind !== 'write')
        throw new Error('The sandbox answered another mutation.');
      if (params.createOnly && !outcome.created)
        throw refuse('already_exists', 'The file already exists.');
      return {
        relativePath: params.relativePath,
        sizeBytes: outcome.size,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        version: version(outcome.size, outcome.mtimeMs),
        modifiedAt: new Date(outcome.mtimeMs).toISOString(),
      };
    },
  );
}

async function directoryCreate(
  files: WebCoreSandboxWrites,
  session: WebCoreSession,
  params: WorkerFilesystemDirectoryCreateParams,
): Promise<WorkerFilesystemDirectoryCreateResult> {
  const namespace = 'worker.filesystem.directory';
  const chatId = scopedChat(session, params.scope);
  const wake = waking(session, params);
  if (!isSafePortableRelativePath(params.relativePath))
    throw refuse('invalid_argument', 'The path is not a safe relative path.', {
      code: 'worker.filesystem.path.invalid',
    });
  return once(
    session,
    'worker.filesystem.directory.create',
    DEFS['worker.filesystem.directory.create'],
    params,
    async () => {
      const outcome = await mutated(
        files,
        session,
        chatId,
        namespace,
        {
          op: 'mkdir',
          fileRootId: params.fileRootId,
          path: params.relativePath,
          createParents: params.createParents,
        },
        { deadlineAt: params._meta.deadlineAt, wake },
      );
      if (outcome.kind !== 'mkdir')
        throw new Error('The sandbox answered another mutation.');
      return {
        fileRootId: params.fileRootId,
        relativePath: params.relativePath,
        createdParentPaths: [...outcome.createdParentPaths],
        version: version(0, outcome.mtimeMs),
      };
    },
  );
}

async function entryDelete(
  files: WebCoreSandboxWrites,
  session: WebCoreSession,
  params: WorkerFilesystemEntryDeleteParams,
): Promise<WorkerFilesystemEntryDeleteResult> {
  const namespace = 'worker.filesystem.entry';
  const chatId = scopedChat(session, params.scope);
  const wake = waking(session, params);
  if (!isSafePortableRelativePath(params.relativePath))
    throw notFound(namespace);
  if (params.disposition !== 'permanent') throw unsupported('disposition');
  const expected = expectedVersion(namespace, params.expectedVersion);
  return once(
    session,
    'worker.filesystem.entry.delete',
    DEFS['worker.filesystem.entry.delete'],
    params,
    async () => {
      await mutated(
        files,
        session,
        chatId,
        namespace,
        {
          op: 'delete',
          fileRootId: params.fileRootId,
          path: params.relativePath,
          recursive: params.recursive,
          ...expected,
        },
        { deadlineAt: params._meta.deadlineAt, wake },
      );
      return {
        deleted: true,
        deletedEntryCount: 1,
        disposition: 'permanent' as const,
      };
    },
  );
}

async function entryMove(
  files: WebCoreSandboxWrites,
  session: WebCoreSession,
  params: WorkerFilesystemEntryMoveParams,
): Promise<WorkerFilesystemEntryMoveResult> {
  const namespace = 'worker.filesystem.entry';
  const chatId = scopedChat(session, params.scope);
  const wake = waking(session, params);
  if (
    !isSafePortableRelativePath(params.fromRelativePath) ||
    !isSafePortableRelativePath(params.toRelativePath)
  )
    throw notFound(namespace);
  if (!params.expectedDestinationAbsent)
    throw unsupported('expectedDestinationAbsent');
  if (params.conflictPolicy !== 'error') throw unsupported('conflictPolicy');
  const expected = expectedVersion(namespace, params.expectedSourceVersion);
  return once(
    session,
    'worker.filesystem.entry.move',
    DEFS['worker.filesystem.entry.move'],
    params,
    async () => {
      const outcome = await mutated(
        files,
        session,
        chatId,
        namespace,
        {
          op: 'move',
          from: {
            fileRootId: params.sourceFileRootId,
            path: params.fromRelativePath,
          },
          to: {
            fileRootId: params.destinationFileRootId,
            path: params.toRelativePath,
          },
          ...expected,
        },
        { deadlineAt: params._meta.deadlineAt, wake },
      );
      if (outcome.kind !== 'move')
        throw new Error('The sandbox answered another mutation.');
      return {
        fromRelativePath: params.fromRelativePath,
        toRelativePath: params.toRelativePath,
        requestedToRelativePath: params.toRelativePath,
        sourceFileRootId: params.sourceFileRootId,
        destinationFileRootId: params.destinationFileRootId,
        conflictPolicy: 'error' as const,
        version: version(outcome.size ?? 0, outcome.mtimeMs),
      };
    },
  );
}

export const WEB_CORE_FILE_WRITE_HANDLERS = {
  fileWrite,
  directoryCreate,
  entryDelete,
  entryMove,
};

async function coreMutation(
  run: (core: CoreFacade) => Promise<WebCoreSandboxMutationOutcome>,
  claim: <T>(run: () => Promise<T>) => Promise<T>,
): Promise<CloudSessionResult<WebCoreSandboxMutationOutcome>> {
  const [
    { CoreApiError, getCoreFacade },
    { codedCoreFailure },
    { CloudWorktreeError },
  ] = await Promise.all([
    import('@/lib/agentic-core/core-facade'),
    import('@/lib/cloud/cloud-session-sandbox-access'),
    import('@/lib/cloud/cloud-worktree-errors'),
  ]);
  let dispatched = false;
  try {
    const value = await claim(() => {
      dispatched = true;
      return run(getCoreFacade());
    });
    return { ok: true, value };
  } catch (error) {
    if (error instanceof CloudWorktreeError)
      return {
        ok: false,
        status: error.status,
        body: { error: { code: error.code, message: error.message } },
      };
    if (error instanceof CoreApiError && error.code === undefined)
      return {
        ok: false,
        status: error.status,
        body: { error: { code: 'CORE_UNAVAILABLE', message: error.message } },
      };
    if (!(error instanceof CoreApiError) && dispatched)
      return {
        ok: false,
        status: 502,
        body: {
          error: {
            code: 'CORE_UNAVAILABLE',
            message: 'The Core request failed in transit.',
          },
        },
      };
    return codedCoreFailure(error);
  }
}

export const SANDBOX_WRITES: WebCoreSandboxWrites = {
  async mutate(userId, chatId, mutation) {
    const [access, { CloudWorktreeError }, { CoreApiError }] =
      await Promise.all([
        import('@/lib/cloud/cloud-session-sandbox-access'),
        import('@/lib/cloud/cloud-worktree-errors'),
        import('@/lib/agentic-core/core-facade'),
      ]);
    const wake = mutation.wake === true;
    const intent = wake ? 'wake' : 'mutate';
    let owned: ReturnType<typeof access.ownedFileSession>;
    try {
      const chat = await access.currentSessionChat(userId, chatId, intent);
      if (!chat.ok) return chat;
      owned = access.ownedFileSession(chat.value, intent);
    } catch (error) {
      if (!(error instanceof CloudWorktreeError)) throw error;
      return {
        ok: false,
        status: error.status,
        body: { error: { code: error.code, message: error.message } },
      };
    }
    const key = access.sessionFileKey(undefined, owned.sandboxBinding);
    if (!key.ok) return access.failure(key.status, key.error);
    if (wake) {
      const refused = await access.wakeSpendabilityFailure(userId, owned);
      if (refused !== null) return refused;
    }
    const roots = await readChatFileRoots(userId, owned.worktreeExternalId);
    if (roots === null) return access.failure(404, 'chat not found');
    const [path, to] = (
      mutation.op === 'move' ? [mutation.from, mutation.to] : [mutation]
    ).map((target) => {
      const root = fileRoot(roots, target.fileRootId);
      if (root === undefined) return null;
      if (touchesExcludedRoot(root, target.path)) throw rootExcluded();
      return corePath(root, target.path);
    });
    if (path == null || to === null)
      return access.failure(404, 'No such file root.');
    const toPath = to ?? '';
    const { accountId, coreAgentSessionId } = owned;
    const options = { key: key.key, wake };
    const claim = <T>(run: () => Promise<T>): Promise<T> =>
      access.withSessionExecutionClaim({
        userId,
        chatId,
        session: owned,
        kind: 'files',
        run,
      });
    const { deadlineAt } = mutation;
    const beforeMutation = (): void => {
      if (deadlineAt !== undefined && Date.parse(deadlineAt) <= Date.now())
        throw new CoreApiError(
          504,
          'The request deadline passed before the write started.',
          'DEADLINE_EXCEEDED',
        );
    };
    return coreMutation(async (core) => {
      beforeMutation();
      switch (mutation.op) {
        case 'write': {
          const written = await core.writeSessionFile(
            accountId,
            coreAgentSessionId,
            {
              path,
              content: mutation.contentBase64,
              encoding: 'base64',
              ...(mutation.expectedSize === undefined
                ? {}
                : {
                    expectedSize: mutation.expectedSize,
                    expectedMtimeMs: mutation.expectedMtimeMs,
                  }),
            },
            options,
          );
          return {
            kind: 'write',
            size: written.size,
            mtimeMs: written.mtimeMs,
            created: written.created,
          };
        }
        case 'mkdir': {
          const root = fileRoot(roots, mutation.fileRootId);
          if (root === undefined) throw new Error('The root resolved above.');
          let recursive = false;
          for (
            let parent = posix.dirname(mutation.path);
            ;
            parent = posix.dirname(parent)
          ) {
            const probe = corePath(root, parent);
            if (probe === '.') break;
            const listed = await core
              .listSessionFiles(accountId, coreAgentSessionId, {
                path: probe,
                depth: 0,
                limit: 1,
                ...options,
              })
              .then(
                (listing) => posix.relative(root.path, listing.path),
                (error: unknown) => {
                  if (
                    error instanceof CoreApiError &&
                    error.code === 'FILE_NOT_FOUND'
                  )
                    return null;
                  throw error;
                },
              );
            if (listed !== null) {
              if (leavesRoot(listed) || touchesExcludedRoot(root, listed))
                throw new CoreApiError(
                  400,
                  'The path leaves its file root.',
                  'PATH_OUTSIDE_WORKSPACE',
                );
              break;
            }
            if (!mutation.createParents || parent === '.')
              throw new CoreApiError(
                404,
                'The parent directory does not exist.',
                'PARENT_NOT_FOUND',
              );
            recursive = true;
          }
          beforeMutation();
          const made = await core.mkdirSessionPath(
            accountId,
            coreAgentSessionId,
            recursive ? { path, recursive: true } : { path },
            options,
          );
          const createdParentPaths = (made.createdParentPaths ?? []).map(
            (parent) => posix.relative(root.path, parent),
          );
          if (
            createdParentPaths.some(
              (parent) => parent === '' || leavesRoot(parent),
            )
          )
            throw new Error('Core reported a parent outside the file root.');
          return {
            kind: 'mkdir',
            mtimeMs: made.mtimeMs ?? Date.now(),
            createdParentPaths,
          };
        }
        case 'delete':
          await core.deleteSessionPath(
            accountId,
            coreAgentSessionId,
            {
              path,
              recursive: mutation.recursive,
              expectedSize: mutation.expectedSize,
              expectedMtimeMs: mutation.expectedMtimeMs,
            },
            options,
          );
          return { kind: 'delete' };
        case 'move': {
          const moved = await core.renameSessionPath(
            accountId,
            coreAgentSessionId,
            {
              fromPath: path,
              toPath,
              expectedSourceSize: mutation.expectedSize,
              expectedSourceMtimeMs: mutation.expectedMtimeMs,
            },
            options,
          );
          return {
            kind: 'move',
            size: moved.size ?? null,
            mtimeMs: moved.mtimeMs ?? Date.now(),
          };
        }
      }
    }, claim);
  },
};

function bind<Params, Result>(
  handler: (
    files: WebCoreSandboxWrites,
    session: WebCoreSession,
    params: Params,
  ) => Promise<Result>,
) {
  return ({
    session,
    params,
  }: {
    readonly session: WebCoreSession;
    readonly params: Params;
  }): Promise<Result> => handler(SANDBOX_WRITES, session, params);
}

export const WEB_CORE_FILE_WRITE_OPERATIONS: Readonly<
  Record<string, WebCoreDomainOperation>
> = {
  'worker.filesystem.file.write': defineWebCoreOperation(
    'worker.filesystem.file.write',
    DEFS['worker.filesystem.file.write'],
    bind(fileWrite),
  ),
  'worker.filesystem.directory.create': defineWebCoreOperation(
    'worker.filesystem.directory.create',
    DEFS['worker.filesystem.directory.create'],
    bind(directoryCreate),
    undefined,
    { requiresLease: true },
  ),
  'worker.filesystem.entry.delete': defineWebCoreOperation(
    'worker.filesystem.entry.delete',
    DEFS['worker.filesystem.entry.delete'],
    bind(entryDelete),
  ),
  'worker.filesystem.entry.move': defineWebCoreOperation(
    'worker.filesystem.entry.move',
    DEFS['worker.filesystem.entry.move'],
    bind(entryMove),
  ),
};

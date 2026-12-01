// ---------------------------------------------------------------------------
// Web core file writes (CAN-4159 part 2a): `worker.filesystem.file.write`,
// `.directory.create`, `.entry.delete` and `.entry.move` on a cloud chat's
// sandbox.
//
// A write names its chat by `scope.chatId` and runs as the REST Files
// mutations do: the caller's chat resolved for mutation, the Core call made
// under the worktree's execution claim. A write wakes the sandbox only when
// it asks to (`wake`, CAN-6114), as `POST files/ops?wake=true` does: the wake
// proof, the chat resolved for `wake`, the work owner and spend gate, then
// Core asked to wake. Only a create-only `file.write` takes `wake`: REST's
// save never wakes. A sleeping sandbox otherwise answers the reads'
// `sandbox_sleeping` refusal. Each write runs once per idempotency key
// (`withIdempotency`).
// Options Core cannot honour (trash, increment, overwrite on move,
// executable, artifact sources) answer
// `capability_unavailable` naming the option, before anything is written.
// `directory.create` requires a live client lease, as its catalog page says.
// `fileRootId` names a root of the chat's catalog (`files.ts`, CAN-5484); the
// adapter maps each root-relative path to the workspace path Core takes.
// ---------------------------------------------------------------------------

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

/** Core's decoded write cap (`MAX_FILE_WRITE_BYTES`), checked before sending. */
const MAX_WRITE_BYTES = 3 * 1024 * 1024;

const DEFS = composeCanopyInstructionRegistries(
  WORKER_FILESYSTEM_WRITE_INSTRUCTION_DEFINITIONS,
  WORKER_FILESYSTEM_ENTRY_INSTRUCTION_DEFINITIONS,
);

type Namespace =
  | 'worker.filesystem.file'
  | 'worker.filesystem.directory'
  | 'worker.filesystem.entry';

/** A root-relative path in the root of the chat's catalog `fileRootId` names. */
export interface WebCoreSandboxPath {
  readonly fileRootId: string;
  readonly path: string;
}

/** One sandbox mutation, as the adapter runs it under the execution claim. */
/**
 * `deadlineAt` (from `_meta`) is checked right before each Core mutation;
 * `wake` resolves the chat to wake it, past the spend gate. A write, delete
 * or move with `expectedMtimeMs` is conditional (a move's on its source).
 */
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
      /** Root-relative, outermost first. */
      readonly createdParentPaths: readonly string[];
    }
  | { readonly kind: 'delete' }
  /** `size` is null for a directory. */
  | {
      readonly kind: 'move';
      readonly size: number | null;
      readonly mtimeMs: number;
    };

export interface WebCoreSandboxWrites {
  /** Resolves the caller's chat for mutation and runs `mutation` on it. */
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

/** Core's expected size and mtime for a `version()` token; none for null. */
function expectedVersion(
  namespace: Namespace,
  token: string | null,
): { expectedSize?: number; expectedMtimeMs?: number } {
  if (token === null) return {};
  const match = /^(\d+):(\d+)$/.exec(token);
  const size = Number(match?.[1]);
  const mtimeMs = Number(match?.[2]);
  // A token this core never minted names no version it can compare.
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

/** A REST failure as the catalog's typed error; anything else is internal. */
function failed(
  namespace: Namespace,
  failure: CloudSessionFailure,
  createOnly = false,
): never {
  const { error } = failure.body;
  const code = typeof error === 'string' ? undefined : error.code;
  const details = typeof error === 'string' ? undefined : error.details;
  const directory = namespace === 'worker.filesystem.directory';
  // The spend gate refused the wake.
  if (failure.status === 402 && typeof error !== 'string')
    throw wakeUnfunded(namespace, error, { code: !directory });
  // Not awake, as for the reads: a stopping sandbox wakes; an expired or
  // failed one waits for a turn to restart it.
  if (isCloudSandboxNotAwakeCode(code))
    throw sandboxSleeping(
      namespace,
      code === 'SANDBOX_STOPPING' ||
        (code === 'SANDBOX_NOT_READY' &&
          typeof details === 'object' &&
          details !== null &&
          Reflect.get(details, 'wakeAllowed') === true),
      // directory.create's catalog codes have no invalidState.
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
  // Only mkdir answers it: Core's cap on recursive levels.
  if (code === 'PATH_TOO_DEEP')
    throw refuse('invalid_argument', 'The path is too deep to create.', {
      code: 'worker.filesystem.path.invalid',
    });
  // Only mkdir answers it: Core's walk met a level that resolves elsewhere.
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
  // 403: the chat's owner left the project's organization (REG-3091).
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
  // Rejected before it ran: the same key runs it once.
  if (failure.status === 429)
    throw refuse('unavailable', 'The chat sandbox is busy.', {
      retry: { kind: 'same_idempotency_key' },
    });
  // A 5xx or a timeout may have applied the write, and only successes are
  // replayed: the caller re-reads the path before deciding to write again.
  if (failure.status >= 500)
    throw refuse('unavailable', 'The write may or may not have applied.', {
      retry: {
        kind: 'after_refresh',
        resource: 'worker.filesystem.directory.list',
      },
    });
  // Typed, so the dispatcher answers this call instead of failing the POST.
  throw refuse(
    'internal',
    `Unexpected cloud files failure (${failure.status}).`,
  );
}

/** Whether a root-relative path leaves its root. */
function leavesRoot(relativePath: string): boolean {
  return (
    relativePath === '..' ||
    relativePath.startsWith('../') ||
    posix.isAbsolute(relativePath)
  );
}

/** A path at, inside or containing another root. */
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

/** Whether a write wakes; checked before anything is resolved, as REST checks it first. */
function waking(
  session: WebCoreSession,
  params: { readonly wake?: boolean },
): boolean {
  if (params.wake !== true) return false;
  requireWakeProof(session);
  return true;
}

/** Runs the mutation once per key; trace metadata is not part of the call. */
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
  // Loaded lazily: the record store brings the persistence layer.
  const { withIdempotency } = await import('@/lib/web-core/idempotency');
  const { deadlineAt } = _meta;
  return withIdempotency(
    session,
    { name, result: definition.result },
    _meta.idempotencyKey,
    params,
    // Checked once the key is ours: a call that waited out its deadline
    // behind another claim never starts its effect.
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
  // Only a create-only write takes `wake`.
  const wake = params.createOnly && waking(session, params);
  if (!isSafePortableRelativePath(params.relativePath))
    throw notFound(namespace);
  if (params.executable === true) throw unsupported('executable');
  if (params.sourceArtifactId != null) throw unsupported('sourceArtifactId');
  if (params.content == null)
    throw refuse('invalid_argument', 'A write needs content.');
  // Content is text: binary sources arrive through `sourceArtifactId`.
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
      // Core's create-only contract, enforced: an update is not a create.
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
        // A directory has no size; the version is only an opaque token.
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
      // shortcut: Core reports no count, so a recursive delete counts its root only; report Core's count when it returns one.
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

/** The handlers by operation, for tests; the dispatcher uses the map below. */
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
    // The claim's own typed refusals (REG-3022) are not Core errors.
    if (error instanceof CloudWorktreeError)
      return {
        ok: false,
        status: error.status,
        body: { error: { code: error.code, message: error.message } },
      };
    // codedCoreFailure rethrows a Core error without a code, such as a timeout.
    if (error instanceof CoreApiError && error.code === undefined)
      return {
        ok: false,
        status: error.status,
        body: { error: { code: 'CORE_UNAVAILABLE', message: error.message } },
      };
    // A reset socket rejects fetch with a TypeError: as uncertain as a 5xx.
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

/** The Core-backed mutations; exported for its wiring test. */
export const SANDBOX_WRITES: WebCoreSandboxWrites = {
  async mutate(userId, chatId, mutation) {
    // Loaded lazily: the chat store brings the persistence layer.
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
    // Core's workspace-relative path for each catalog path through its own
    // root, so a move may cross roots; an unknown root or an excluded path is
    // refused before anything is written.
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
    // Through the coded failure path, so failed() answers deadline_exceeded.
    const beforeMutation = (): void => {
      if (deadlineAt !== undefined && Date.parse(deadlineAt) <= Date.now())
        throw new CoreApiError(
          504,
          'The request deadline passed before the write started.',
          'DEADLINE_EXCEEDED',
        );
    };
    return coreMutation(async (core) => {
      // Admission and any preflight read may outlast the deadline.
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
          // Non-recursive mkdir has no typed error for a missing parent, and
          // Core contains a path in the workspace, not in a file root: each
          // parent is listed up to the first that exists, whose canonical
          // path (as Core lists it) must stay in the root; the root itself is
          // never made. Core recurses only when a parent is missing.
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
          // Core refuses an existing leaf (PATH_EXISTS), recursive or not.
          const made = await core.mkdirSessionPath(
            accountId,
            coreAgentSessionId,
            recursive ? { path, recursive: true } : { path },
            options,
          );
          // Core's are workspace-relative; under a checked ancestor, all are
          // in the root.
          const createdParentPaths = (made.createdParentPaths ?? []).map(
            (parent) => posix.relative(root.path, parent),
          );
          // The root itself ('') was gone after the probe: Core recreated it.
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

/** Binds a handler to the Core mutations; the session is the connection's. */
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
    // Its catalog page injects a client lease; PR 0's gate enforces it.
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

// ---------------------------------------------------------------------------
// Browser reads of a cloud repository worktree's git changes (REG-3024).
//
// Fetches `GET /api/cloud/chats/:chatId/git/{changes,diff}` (always
// `wake=false`: these reads never start a sandbox or bill) and maps the
// answers onto the shared Portal contracts the Changed files section and the
// diff viewer render. Every incomplete answer becomes explicit metadata, never
// an empty list or a zero count presented as complete.
//
// With `canopy-web-core-client` on and `worker.git.diff.get` revision 2
// advertised, the same reads are that query on the web core connection
// (CAN-6093), one call per repository a pull request refresh listed, mapped
// back to the routes' bodies.
// ---------------------------------------------------------------------------

import { z } from 'zod';
import type {
  CloudSessionGitChangedFile,
  CloudSessionGitChanges,
  CloudSessionGitDiff,
  CloudSessionGitScope,
} from '@canopy/protocol/cloud-session';
import type {
  RemoteControlChangedFile,
  RemoteControlChangedFiles,
  RemoteControlChangedFilesNotice,
  RemoteControlDiffPayload,
  RemoteControlDiffReadPayload,
} from '@canopy/protocol/remote-control/shell';
import {
  WorkerGitDiffGetResultSchema,
  type CanopyErrorPayload,
  type WorkerGitDiffGetResult,
} from '@canopy/protocol/canopy-core';
import { fetchBackendUrl } from '@/lib/backend-api/base';
import { GENERIC_FAILURE_MESSAGE } from '@/components/chat/cloud-request-error';
import { CloudFileRequestError } from '@/lib/canopy-client/cloud-file-errors';
import type { WebCoreConnection } from '@/lib/web-core-client/web-core-connection';

/** A read's answer, or the sandbox is asleep and was deliberately not woken. */
export type CloudGitRead<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | { readonly kind: 'sleeping' };

const scopeSchema = z.enum(['uncommitted', 'committed', 'combined']);

const changedFileSchema = z.object({
  filePath: z.string().min(1),
  status: z.enum([
    'added',
    'modified',
    'deleted',
    'renamed',
    'copied',
    'type_changed',
    'untracked',
  ]),
  previousPath: z.string().optional(),
  staged: z.boolean().optional(),
  insertions: z.number().int().optional(),
  deletions: z.number().int().optional(),
  binary: z.boolean().optional(),
});

const changesSchema = z.object({
  generation: z.string().nullable(),
  repositories: z.array(
    z.discriminatedUnion('state', [
      z.object({
        state: z.literal('OK'),
        changes: z.object({
          repoId: z.string(),
          repository: z.string().optional(),
          repoName: z.string().optional(),
          scope: scopeSchema,
          base: z.string().nullable(),
          headSha: z.string(),
          mergeBaseSha: z.string().nullable(),
          truncated: z.boolean(),
          files: z.array(changedFileSchema),
        }),
      }),
      z.object({
        state: z.literal('ERROR'),
        repoId: z.string(),
        repository: z.string().optional(),
        repoName: z.string().optional(),
        error: z.object({ code: z.string(), message: z.string() }),
      }),
    ]),
  ),
});

const diffSchema = z.object({
  repoId: z.string(),
  scope: scopeSchema,
  base: z.string().nullable(),
  headSha: z.string(),
  mergeBaseSha: z.string().nullable(),
  generation: z.string().nullable(),
  path: z.string(),
  patch: z.string(),
  binary: z.boolean(),
  truncated: z.boolean(),
});

const codedErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});

const BASE_UNAVAILABLE_CODES: ReadonlySet<string> = new Set([
  'GIT_BASE_REQUIRED',
  'GIT_BASE_NOT_FOUND',
  'GIT_MERGE_BASE_NOT_FOUND',
]);

const BASE_UNAVAILABLE_COPY =
  "The base branch isn't available, so committed changes can't be compared.";

/** The diff viewer's error text for a refused diff read. */
function diffErrorMessage(code: string | undefined): string {
  if (code === 'SANDBOX_NOT_READY') {
    return 'Project is sleeping. The diff loads when it wakes.';
  }
  if (code !== undefined && BASE_UNAVAILABLE_CODES.has(code)) {
    return BASE_UNAVAILABLE_COPY;
  }
  if (code === 'GIT_HEAD_UNBORN') return 'This branch has no commits yet.';
  return "Couldn't load this diff.";
}

async function readGitRoute<T>(
  path: string,
  schema: z.ZodType<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  const response = await fetchBackendUrl(path, {
    cache: 'no-store',
    ...(signal === undefined ? {} : { signal }),
  });
  const body: unknown = await response.json().catch((): unknown => null);
  if (!response.ok) {
    const coded = codedErrorSchema.safeParse(body);
    throw coded.success
      ? new CloudFileRequestError(
          response.status,
          coded.data.error.code,
          coded.data.error.details,
          coded.data.error.message,
        )
      : new CloudFileRequestError(response.status);
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new CloudFileRequestError(
      502,
      undefined,
      undefined,
      'cloud git read returned an unreadable body',
    );
  }
  return parsed.data;
}

function gitPath(
  chatId: string,
  route: 'changes' | 'diff',
  query: Readonly<Record<string, string | undefined>>,
): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, value);
  }
  return `/cloud/chats/${encodeURIComponent(chatId)}/git/${route}?${params.toString()}`;
}

/**
 * One scope of the chat's worktree changes, every repository or one. A
 * sleeping sandbox is an answer, not a failure: it is never woken here.
 */
export async function fetchCloudGitChanges(
  chatId: string,
  scope: CloudSessionGitScope,
  options: { readonly repoId?: string; readonly signal?: AbortSignal } = {},
): Promise<CloudGitRead<CloudSessionGitChanges>> {
  try {
    const value = await readGitRoute(
      gitPath(chatId, 'changes', {
        scope,
        wake: 'false',
        repoId: options.repoId,
      }),
      changesSchema,
      options.signal,
    );
    return { kind: 'ok', value };
  } catch (error) {
    if (
      error instanceof CloudFileRequestError &&
      error.code === 'SANDBOX_NOT_READY'
    ) {
      return { kind: 'sleeping' };
    }
    throw error;
  }
}

/**
 * One path's patch. A refusal is rethrown with the diff viewer's copy as its
 * message and Core's code kept on `code`.
 */
export async function fetchCloudGitDiff(
  chatId: string,
  args: {
    readonly scope: CloudSessionGitScope;
    readonly repoId?: string;
    readonly path: string;
  },
  options: { readonly signal?: AbortSignal } = {},
): Promise<CloudSessionGitDiff> {
  try {
    return await readGitRoute(
      gitPath(chatId, 'diff', {
        scope: args.scope,
        wake: 'false',
        repoId: args.repoId,
        path: args.path,
      }),
      diffSchema,
      options.signal,
    );
  } catch (error) {
    if (error instanceof CloudFileRequestError) {
      throw new CloudFileRequestError(
        error.status,
        error.code,
        error.details,
        diffErrorMessage(error.code),
      );
    }
    throw error;
  }
}

/**
 * The name an entry shows: the one a multi-repository worktree gives it
 * (REG-3023), else the repository's own name from `owner/name`.
 */
function repoNameOf(entry: {
  readonly repository?: string;
  readonly repoName?: string;
}): string | undefined {
  const { repository, repoName } = entry;
  if (repoName !== undefined) return repoName;
  if (repository === undefined) return undefined;
  const slash = repository.lastIndexOf('/');
  return slash === -1 ? repository : repository.slice(slash + 1);
}

function remoteControlFile(
  file: CloudSessionGitChangedFile,
  repoId: string,
  repoName: string | undefined,
): RemoteControlChangedFile {
  return {
    filePath: file.filePath,
    // The shared status vocabulary spells it with a hyphen.
    status: file.status === 'type_changed' ? 'type-changed' : file.status,
    ...(file.previousPath === undefined
      ? {}
      : { previousPath: file.previousPath }),
    ...(file.staged === undefined ? {} : { staged: file.staged }),
    ...(file.insertions === undefined ? {} : { insertions: file.insertions }),
    ...(file.deletions === undefined ? {} : { deletions: file.deletions }),
    ...(file.binary === true ? { binary: true } : {}),
    repoId,
    ...(repoName === undefined ? {} : { repoName }),
  };
}

function notice(
  kind: RemoteControlChangedFilesNotice['kind'],
  repoId: string,
  named: { readonly repository?: string; readonly repoName?: string },
): RemoteControlChangedFilesNotice {
  const repoName = repoNameOf(named);
  return {
    kind,
    ...(repoId === '' ? {} : { repoId }),
    ...(repoName === undefined ? {} : { repoName }),
  };
}

interface ScopeProjection {
  readonly files: RemoteControlChangedFile[];
  readonly notices: RemoteControlChangedFilesNotice[];
}

function projectScope(
  changes: CloudSessionGitChanges,
  scope: 'uncommitted' | 'committed',
): ScopeProjection {
  const files: RemoteControlChangedFile[] = [];
  const notices: RemoteControlChangedFilesNotice[] = [];
  for (const entry of changes.repositories) {
    if (entry.state === 'ERROR') {
      notices.push(
        notice(
          scope === 'committed' && BASE_UNAVAILABLE_CODES.has(entry.error.code)
            ? 'base_unavailable'
            : 'unavailable',
          entry.repoId,
          entry,
        ),
      );
      continue;
    }
    const { repoId } = entry.changes;
    const repoName = repoNameOf(entry.changes);
    files.push(
      ...entry.changes.files.map((file) =>
        remoteControlFile(file, repoId, repoName),
      ),
    );
    if (entry.changes.truncated) {
      notices.push(notice('truncated', repoId, entry.changes));
    }
  }
  return { files, notices };
}

/** Notices in first-seen order, one per kind and repository. */
function uniqueNotices(
  notices: readonly RemoteControlChangedFilesNotice[],
): RemoteControlChangedFilesNotice[] {
  const seen = new Set<string>();
  return notices.filter((item) => {
    const key = `${item.kind}:${item.repoId ?? item.repoName ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * The worktree's Changed files lists from its uncommitted and committed
 * reads. A scope the sandbox's sleep kept from being read keeps `previous`'s
 * list (empty when there is none) under a `sleeping` notice.
 */
export function toRemoteControlChangedFiles(input: {
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
  readonly uncommitted: CloudGitRead<CloudSessionGitChanges>;
  readonly committed: CloudGitRead<CloudSessionGitChanges>;
  readonly previous?: RemoteControlChangedFiles;
}): RemoteControlChangedFiles {
  const sleeping =
    input.uncommitted.kind === 'sleeping' ||
    input.committed.kind === 'sleeping';
  const uncommitted =
    input.uncommitted.kind === 'ok'
      ? projectScope(input.uncommitted.value, 'uncommitted')
      : { files: [...(input.previous?.uncommitted ?? [])], notices: [] };
  const committed =
    input.committed.kind === 'ok'
      ? projectScope(input.committed.value, 'committed')
      : { files: [...(input.previous?.committed ?? [])], notices: [] };
  const notices = uniqueNotices([
    ...(sleeping ? [{ kind: 'sleeping' as const }] : []),
    ...uncommitted.notices,
    ...committed.notices,
  ]);
  return {
    workspaceLocalId: input.workspaceLocalId,
    worktreeLocalId: input.worktreeLocalId,
    uncommitted: uncommitted.files,
    committed: committed.files,
    ...(notices.length === 0 ? {} : { notices }),
  };
}

/** Desktop's range labels: `<base>...HEAD`, `<merge base>..WORKTREE`. */
function rangeLabelOf(diff: CloudSessionGitDiff): string | undefined {
  if (diff.scope === 'committed') {
    return diff.base === null ? undefined : `${diff.base}...HEAD`;
  }
  if (diff.scope === 'combined') {
    return diff.mergeBaseSha === null
      ? 'HEAD..WORKTREE'
      : `${diff.mergeBaseSha.slice(0, 12)}..WORKTREE`;
  }
  return undefined;
}

/**
 * The diff viewer's payload: the path's patch with its bounds, beside the
 * changed-file roster of the same repository and scope.
 */
export function toRemoteControlDiffPayload(input: {
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
  readonly diff: CloudSessionGitDiff;
  readonly roster: CloudSessionGitChanges;
}): RemoteControlDiffPayload {
  const { diff } = input;
  // A roster that does not list this repository (unreadable, asleep or
  // errored) is an incomplete file list, not an empty one.
  let rosterTruncated = true;
  const files: RemoteControlChangedFile[] = [];
  for (const entry of input.roster.repositories) {
    if (entry.state !== 'OK' || entry.changes.repoId !== diff.repoId) continue;
    const repoName = repoNameOf(entry.changes);
    files.push(
      ...entry.changes.files.map((file) =>
        remoteControlFile(file, entry.changes.repoId, repoName),
      ),
    );
    rosterTruncated = entry.changes.truncated;
  }
  const rangeLabel = rangeLabelOf(diff);
  return {
    workspaceLocalId: input.workspaceLocalId,
    worktreeLocalId: input.worktreeLocalId,
    filePath: diff.path,
    files,
    patch: diff.patch,
    ...(rangeLabel === undefined ? {} : { rangeLabel }),
    ...(rosterTruncated ? { truncated: true } : {}),
    ...(diff.truncated ? { oversized: true } : {}),
    ...(diff.binary ? { binary: true } : {}),
  };
}

/**
 * The cloud adapter's `diff.read` for a repository worktree, read through
 * `chatId`'s session: the requested path's patch and the same repository's
 * roster for the same source, in parallel. A roster that cannot be read
 * leaves the patch shown with its file list marked incomplete. A path-less
 * (whole-worktree) request is refused: Core diffs one path at a time.
 */
export async function readCloudWorktreeDiff(
  request: RemoteControlDiffReadPayload,
  chatId: string,
): Promise<RemoteControlDiffPayload> {
  if (request.path === undefined || request.path === '') {
    throw new Error('Select a file to see its diff.');
  }
  // Desktop reads an omitted source as uncommitted.
  const scope = request.source ?? 'uncommitted';
  const repo = request.repoId === undefined ? {} : { repoId: request.repoId };
  const [diff, roster] = await Promise.all([
    fetchCloudGitDiff(chatId, { scope, path: request.path, ...repo }),
    // Only the patch can fail the read: any list failure, sleeping or not,
    // leaves an unlisted roster that the payload marks incomplete.
    fetchCloudGitChanges(chatId, scope, repo).catch((): undefined => undefined),
  ]);
  return toRemoteControlDiffPayload({
    workspaceLocalId: request.workspaceId,
    worktreeLocalId: request.worktreeId,
    diff,
    roster:
      roster?.kind === 'ok'
        ? roster.value
        : { generation: null, repositories: [] },
  });
}

/**
 * A repository worktree on the web core connection: its project and itself,
 * and its repositories as a pull request refresh listed them, the root first.
 */
export interface CloudGitWebCoreTarget {
  readonly connection: WebCoreConnection;
  readonly scope: { readonly workspaceId: string; readonly worktreeId: string };
  readonly repositories: () => Promise<
    readonly { readonly repoId: string; readonly repoName: string }[]
  >;
}

// The routes' scopes as ranges; an omitted base is the worktree row's.
const WEB_CORE_RANGES = {
  uncommitted: { base: 'HEAD', head: 'WORKTREE' },
  committed: { head: 'HEAD' },
  combined: { head: 'WORKTREE' },
} as const;

const WEB_CORE_STATUS: Readonly<Record<string, number>> = {
  invalid_argument: 400,
  not_found: 404,
  failed_precondition: 409,
  conflict: 409,
};

const UNREADABLE = (): CloudFileRequestError =>
  new CloudFileRequestError(
    502,
    undefined,
    undefined,
    'cloud git read returned an unreadable body',
  );

/** The Core code the route would have answered a web core refusal with. */
function routeCodeOf(error: CanopyErrorPayload): string | undefined {
  const { details } = error;
  if (typeof details !== 'object' || details === null) return undefined;
  const reason: unknown = Reflect.get(details, 'reason');
  if (reason === 'sandbox_sleeping') return 'SANDBOX_NOT_READY';
  if (reason === 'repository_not_ready') return 'GIT_REPOSITORY_NOT_READY';
  const gitCode: unknown = Reflect.get(details, 'gitCode');
  return reason === 'repository_refused' && typeof gitCode === 'string'
    ? gitCode
    : undefined;
}

function webCoreFailure(
  error: CanopyErrorPayload,
  code: string | undefined,
  message: string,
): CloudFileRequestError {
  return new CloudFileRequestError(
    WEB_CORE_STATUS[error.kind] ?? 502,
    code,
    undefined,
    message,
  );
}

type WebCoreGitRead =
  | { readonly ok: true; readonly result: WorkerGitDiffGetResult }
  | { readonly ok: false; readonly error: CanopyErrorPayload };

async function readOverWebCore(
  target: CloudGitWebCoreTarget,
  repoId: string,
  scope: CloudSessionGitScope,
  paths?: readonly string[],
): Promise<WebCoreGitRead> {
  const reply = await target.connection.invoker.request('worker.git.diff.get', {
    scope: target.scope,
    repoId,
    ...WEB_CORE_RANGES[scope],
    ...(paths === undefined ? {} : { paths: [...paths] }),
  });
  if (!reply.ok) return { ok: false, error: reply.error };
  const parsed = WorkerGitDiffGetResultSchema.safeParse(reply.value);
  // Without revision 2 output the route's answer cannot be rebuilt.
  if (!parsed.success || parsed.data.headSha === undefined) throw UNREADABLE();
  return { ok: true, result: parsed.data };
}

/** One repository's revision 2 result as the `git/changes` route's entry. */
function routeEntry(
  result: WorkerGitDiffGetResult,
  scope: CloudSessionGitScope,
  repoId: string,
  repoName: string,
): unknown {
  return {
    state: 'OK',
    changes: {
      repoId: result.repoId ?? repoId,
      repoName,
      scope,
      base: result.base ?? null,
      headSha: result.headSha,
      mergeBaseSha: result.mergeBaseSha ?? null,
      truncated: result.filesTruncated === true,
      files: result.files.map((file) => ({
        filePath: file.path,
        status: file.status,
        ...(file.previousPath === null
          ? {}
          : { previousPath: file.previousPath }),
        ...(file.staged === undefined ? {} : { staged: file.staged }),
        // shortcut: one flag for both counts; Core omits them together.
        ...(file.counted === false
          ? {}
          : { insertions: file.additions, deletions: file.deletions }),
        ...(file.binary === true ? { binary: true } : {}),
      })),
    },
  };
}

/**
 * One scope of the worktree's changes over `worker.git.diff.get`, answering
 * what `git/changes` answers: a repository's Git refusal is its entry, a
 * sleeping sandbox is an answer, and any other refusal fails the read. The
 * read carries no sandbox generation; the loader compares heads instead.
 */
export async function fetchCloudGitChangesOverWebCore(
  target: CloudGitWebCoreTarget,
  scope: CloudSessionGitScope,
): Promise<CloudGitRead<CloudSessionGitChanges>> {
  const rows = await target.repositories();
  const reads = await Promise.all(
    rows.map((row) => readOverWebCore(target, row.repoId, scope)),
  );
  const repositories: unknown[] = [];
  for (const [index, read] of reads.entries()) {
    const row = rows[index]!;
    if (read.ok) {
      repositories.push(
        routeEntry(read.result, scope, row.repoId, row.repoName),
      );
      continue;
    }
    const code = routeCodeOf(read.error);
    // The route's first sandbox-level refusal decides the whole read.
    if (code === 'SANDBOX_NOT_READY') return { kind: 'sleeping' };
    // No route code: REST's generic copy, never raw text (CAN-6924).
    if (code === undefined)
      throw webCoreFailure(read.error, code, GENERIC_FAILURE_MESSAGE);
    if (!code.startsWith('GIT_'))
      throw webCoreFailure(read.error, code, read.error.message);
    repositories.push({
      state: 'ERROR',
      repoId: row.repoId,
      repoName: row.repoName,
      error: { code, message: read.error.message },
    });
  }
  const parsed = changesSchema.safeParse({ generation: null, repositories });
  if (!parsed.success) throw UNREADABLE();
  return { kind: 'ok', value: parsed.data };
}

/**
 * The cloud adapter's `diff.read` over `worker.git.diff.get`: the path's
 * patch and the same repository's roster, in parallel, as
 * {@link readCloudWorktreeDiff} reads them from the routes; only the patch
 * can fail the read.
 */
export async function readCloudWorktreeDiffOverWebCore(
  request: RemoteControlDiffReadPayload,
  target: CloudGitWebCoreTarget,
): Promise<RemoteControlDiffPayload> {
  const { path } = request;
  if (path === undefined || path === '') {
    throw new Error('Select a file to see its diff.');
  }
  const scope = request.source ?? 'uncommitted';
  const rows = await target.repositories().catch((): never => {
    throw new CloudFileRequestError(
      502,
      undefined,
      undefined,
      diffErrorMessage(undefined),
    );
  });
  // A single repository answers to any of its ids, as the route reads them.
  const row =
    rows.length === 1
      ? rows[0]
      : rows.find((each) => each.repoId === request.repoId);
  const repoId =
    request.repoId ?? (rows.length === 1 ? row?.repoId : undefined);
  if (repoId === undefined || row === undefined) {
    const code =
      request.repoId === undefined ? 'GIT_REPOSITORY_REQUIRED' : undefined;
    throw new CloudFileRequestError(
      request.repoId === undefined ? 400 : 404,
      code,
      undefined,
      diffErrorMessage(code),
    );
  }
  const [read, listed] = await Promise.all([
    readOverWebCore(target, repoId, scope, [path]),
    readOverWebCore(target, repoId, scope).catch((): undefined => undefined),
  ]);
  if (!read.ok) {
    const code = routeCodeOf(read.error);
    throw webCoreFailure(read.error, code, diffErrorMessage(code));
  }
  const { result } = read;
  const file = result.files.find((each) => each.path === path);
  // Only a listed file has a patch here.
  if (file === undefined)
    throw new CloudFileRequestError(
      404,
      undefined,
      undefined,
      diffErrorMessage(undefined),
    );
  // An unread roster is an incomplete file list, as the route's.
  const roster = changesSchema.safeParse({
    generation: null,
    repositories:
      listed?.ok === true
        ? [routeEntry(listed.result, scope, row.repoId, row.repoName)]
        : [],
  });
  const diff = diffSchema.safeParse({
    repoId: result.repoId ?? repoId,
    scope,
    base: result.base ?? null,
    headSha: result.headSha,
    mergeBaseSha: result.mergeBaseSha ?? null,
    generation: null,
    path: file.path,
    patch: file.patch ?? '',
    binary: file.binary === true,
    truncated: file.patchTruncated === true,
  });
  if (!roster.success || !diff.success) throw UNREADABLE();
  return toRemoteControlDiffPayload({
    workspaceLocalId: request.workspaceId,
    worktreeLocalId: request.worktreeId,
    diff: diff.data,
    roster: roster.data,
  });
}

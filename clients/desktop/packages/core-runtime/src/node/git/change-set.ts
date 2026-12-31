import type {
  WorkerGitDiffFile,
  WorkerGitDiffFileStatus,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../runtime/errors';

export const GIT_OBJECT_ID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export type GitChangeSetRange =
  | { readonly kind: 'worktree'; readonly base: string }
  | { readonly kind: 'objects'; readonly base: string; readonly head: string };

export type GitChangeSetRead =
  | { readonly kind: 'diff-name-status'; readonly range: GitChangeSetRange }
  | { readonly kind: 'diff-numstat'; readonly range: GitChangeSetRange }
  | { readonly kind: 'untracked-files' }
  | { readonly kind: 'unmerged-files' }
  | { readonly kind: 'object-exists'; readonly object: string };

export function isGitChangeSetRevision(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    (value === 'HEAD' || GIT_OBJECT_ID_PATTERN.test(value))
  );
}

export function gitChangeSetRangeArgs(range: GitChangeSetRange): string[] {
  return range.kind === 'worktree'
    ? [range.base]
    : [`${range.base}..${range.head}`];
}

export function gitChangeSetReadArgs(read: GitChangeSetRead): string[] {
  switch (read.kind) {
    case 'diff-name-status':
      return [
        'diff',
        ...gitChangeSetRangeArgs(read.range),
        '--name-status',
        '-z',
        '--find-renames',
        '--find-copies',
      ];
    case 'diff-numstat':
      return [
        'diff',
        ...gitChangeSetRangeArgs(read.range),
        '--numstat',
        '-z',
        '--find-renames',
        '--find-copies',
      ];
    case 'untracked-files':
      return ['ls-files', '--others', '--exclude-standard', '-z'];
    case 'unmerged-files':
      return ['ls-files', '--unmerged', '-z'];
    case 'object-exists':
      return ['rev-parse', '--verify', '--quiet', `${read.object}^{object}`];
  }
}

export interface GitUntrackedEstimate {
  readonly insertions: number;
  readonly binary: boolean;
  readonly confined?: true;
}

export const GIT_CHANGE_SET_MAX_UNTRACKED_FILES = 200;

export interface GitChangeSetReader {
  read(this: void, read: GitChangeSetRead): Promise<string>;
  estimateUntracked(
    this: void,
    paths: readonly string[],
  ): Promise<readonly GitUntrackedEstimate[]>;
}

export type GitReadOutcome =
  | { readonly ok: true; readonly stdout: string }
  | { readonly ok: false; readonly error: unknown };

export interface GitChangeSetSample {
  readonly range: GitChangeSetRange;
  readonly nameStatus: GitReadOutcome;
  readonly numstat: GitReadOutcome;
  readonly untracked: GitReadOutcome | null;
  readonly unmerged: GitReadOutcome | null;
  readonly untrackedEstimates: readonly GitUntrackedEstimate[];
}

function settle(promise: Promise<string>): Promise<GitReadOutcome> {
  return promise.then(
    (stdout): GitReadOutcome => ({ ok: true, stdout }),
    (error: unknown): GitReadOutcome => ({ ok: false, error }),
  );
}

function fields(stdout: string): string[] {
  const parts = stdout.split('\0');
  if (parts[parts.length - 1] === '') parts.pop();
  return parts;
}

export function parseGitPathListZ(stdout: string): string[] {
  return fields(stdout);
}

export interface GitNameStatusRecord {
  readonly code: string;
  readonly path: string;
  readonly previousPath?: string;
}

export function parseGitNameStatusZ(stdout: string): GitNameStatusRecord[] {
  const parts = fields(stdout);
  const records: GitNameStatusRecord[] = [];
  for (let index = 0; index < parts.length;) {
    const code = parts[index] ?? '';
    const paired = code.startsWith('R') || code.startsWith('C');
    const first = parts[index + 1];
    const second = paired ? parts[index + 2] : undefined;
    index += paired ? 3 : 2;
    if (first === undefined || (paired && second === undefined)) break;
    records.push(
      second === undefined
        ? { code, path: first }
        : { code, path: second, previousPath: first },
    );
  }
  return records;
}

export interface GitNumstatRecord {
  readonly added: string;
  readonly deleted: string;
  readonly path: string;
  readonly previousPath?: string;
}

export function parseGitNumstatZ(stdout: string): GitNumstatRecord[] {
  const parts = fields(stdout);
  const records: GitNumstatRecord[] = [];
  for (let index = 0; index < parts.length;) {
    const [added = '', deleted = '', ...rest] = (parts[index] ?? '').split(
      '\t',
    );
    const inlinePath = rest.join('\t');
    if (inlinePath !== '') {
      records.push({ added, deleted, path: inlinePath });
      index += 1;
      continue;
    }
    const previousPath = parts[index + 1];
    const path = parts[index + 2];
    index += 3;
    if (previousPath === undefined || path === undefined) break;
    records.push({ added, deleted, path, previousPath });
  }
  return records;
}

export interface GitUnmergedRecord {
  readonly entry: string;
  readonly path: string;
}

export function parseGitUnmergedZ(stdout: string): GitUnmergedRecord[] {
  return fields(stdout).flatMap((field) => {
    const tab = field.indexOf('\t');
    return tab === -1
      ? []
      : [{ entry: field.slice(0, tab), path: field.slice(tab + 1) }];
  });
}

export async function sampleGitChangeSet(
  reader: GitChangeSetReader,
  range: GitChangeSetRange,
): Promise<GitChangeSetSample> {
  const worktree = range.kind === 'worktree';
  const [nameStatus, numstat, untracked, unmerged] = await Promise.all([
    settle(reader.read({ kind: 'diff-name-status', range })),
    settle(reader.read({ kind: 'diff-numstat', range })),
    worktree ? settle(reader.read({ kind: 'untracked-files' })) : null,
    worktree ? settle(reader.read({ kind: 'unmerged-files' })) : null,
  ]);
  const listed =
    untracked?.ok === true
      ? parseGitPathListZ(untracked.stdout).slice(
          0,
          GIT_CHANGE_SET_MAX_UNTRACKED_FILES,
        )
      : [];
  return {
    range,
    nameStatus,
    numstat,
    untracked,
    unmerged,
    untrackedEstimates:
      listed.length === 0 ? [] : await reader.estimateUntracked(listed),
  };
}

export function gitChangeSetStatus(code: string): WorkerGitDiffFileStatus {
  switch (code[0]) {
    case 'A':
      return 'added';
    case 'M':
      return 'modified';
    case 'D':
      return 'deleted';
    case 'R':
      return 'renamed';
    case 'C':
      return 'copied';
    case 'T':
      return 'type_changed';
    case 'U':
      return 'unmerged';
    default:
      return 'unknown';
  }
}

const byPath = (left: WorkerGitDiffFile, right: WorkerGitDiffFile): number =>
  left.path < right.path ? -1 : left.path > right.path ? 1 : 0;

function count(text: string): number {
  return text === '-' ? 0 : Number.parseInt(text, 10) || 0;
}

function changedFiles(
  sample: GitChangeSetSample,
  nameStatus: string,
  numstat: string,
): { files: WorkerGitDiffFile[]; truncated: boolean } {
  const files = new Map<string, WorkerGitDiffFile>();
  for (const record of parseGitNameStatusZ(nameStatus))
    files.set(record.path, {
      path: record.path,
      previousPath: record.previousPath ?? null,
      status: gitChangeSetStatus(record.code),
      additions: 0,
      deletions: 0,
      patch: null,
    });
  for (const record of parseGitNumstatZ(numstat)) {
    const existing = files.get(record.path);
    if (!existing) continue;
    const binary = record.added === '-' && record.deleted === '-';
    files.set(record.path, {
      ...existing,
      additions: count(record.added),
      deletions: count(record.deleted),
      ...(binary ? { binary: true } : {}),
    });
  }
  if (sample.unmerged?.ok === true)
    for (const { path } of parseGitUnmergedZ(sample.unmerged.stdout)) {
      const existing = files.get(path);
      files.set(
        path,
        existing
          ? { ...existing, status: 'unmerged' }
          : {
              path,
              previousPath: null,
              status: 'unmerged',
              additions: 0,
              deletions: 0,
              patch: null,
            },
      );
    }
  let truncated = false;
  if (sample.untracked?.ok === true) {
    const untracked = parseGitPathListZ(sample.untracked.stdout);
    truncated = untracked.length > GIT_CHANGE_SET_MAX_UNTRACKED_FILES;
    untracked
      .slice(0, GIT_CHANGE_SET_MAX_UNTRACKED_FILES)
      .forEach((path, index) => {
        if (files.has(path)) return;
        const estimate = sample.untrackedEstimates[index];
        files.set(path, {
          path,
          previousPath: null,
          status: 'untracked',
          additions: estimate?.insertions ?? 0,
          deletions: 0,
          patch: null,
          ...(estimate?.binary === true ? { binary: true } : {}),
        });
      });
  }
  return { files: Array.from(files.values()).sort(byPath), truncated };
}

function endpoints(range: GitChangeSetRange): string[] {
  return range.kind === 'worktree' ? [range.base] : [range.base, range.head];
}

async function exists(
  reader: GitChangeSetReader,
  object: string,
): Promise<boolean> {
  try {
    await reader.read({ kind: 'object-exists', object });
    return true;
  } catch (error) {
    if (
      Reflect.get(Object(error), 'code') === 1 ||
      Reflect.get(Object(error), 'exitCode') === 1
    )
      return false;
    throw error;
  }
}

function internal(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'internal',
      message: 'Git could not compare the repository.',
      retry: { kind: 'never' },
    },
    cause,
  );
}

async function diffFailure(
  reader: GitChangeSetReader,
  range: GitChangeSetRange,
  cause: unknown,
): Promise<CanopyOperationError> {
  for (const object of endpoints(range)) {
    let present: boolean;
    try {
      present = await exists(reader, object);
    } catch {
      return internal(cause);
    }
    if (present) continue;
    return object === 'HEAD'
      ? new CanopyOperationError(
          {
            kind: 'failed_precondition',
            code: 'worker.git.diff.invalidState',
            message: 'The repository has no commit yet.',
            retry: { kind: 'after_refresh', resource: 'repository' },
          },
          cause,
        )
      : new CanopyOperationError(
          {
            kind: 'not_found',
            code: 'worker.git.diff.notFound',
            message: 'The object is not in the repository.',
            retry: { kind: 'never' },
          },
          cause,
        );
  }
  return internal(cause);
}

export async function toWorkerGitChangedFiles(
  reader: GitChangeSetReader,
  sample: GitChangeSetSample,
): Promise<{ files: WorkerGitDiffFile[]; truncated: boolean }> {
  const { nameStatus, numstat } = sample;
  if (!nameStatus.ok)
    throw await diffFailure(reader, sample.range, nameStatus.error);
  if (!numstat.ok) throw await diffFailure(reader, sample.range, numstat.error);
  for (const listing of [sample.untracked, sample.unmerged])
    if (listing && !listing.ok) throw internal(listing.error);
  return changedFiles(sample, nameStatus.stdout, numstat.stdout);
}

import { createHash } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { worktreeRowUuid } from '../worktree-identity';
import type { W5Resource } from './commit-log';
import type {
  W5CaptureFile,
  W5CaptureResult,
  W5FileImage,
} from './capture-contract';
import { isRecord } from './is-record';

export type W5FileUnverifiedReason =
  | 'not-captured'
  | 'unreadable'
  | 'abandoned-history'
  | 'pending'
  | 'untracked'
  | 'pre-log'
  | 'foreign-preimage'
  | 'diverged'
  | 'evidence-unavailable';

export type W5FileProvenance =
  | { readonly status: 'canonical'; readonly fingerprint: string | null }
  | { readonly status: 'unverified'; readonly reason: W5FileUnverifiedReason };

export type W5RevisionUnverifiedReason =
  | W5FileUnverifiedReason
  | 'projection-incomplete'
  | 'duplicate-row'
  | 'no-revision';

export type W5RevisionEligibility =
  | { readonly status: 'eligible'; readonly revision: number }
  | {
      readonly status: 'unverified';
      readonly reason: W5RevisionUnverifiedReason;
    };

export type W5ProjectionCompleteness = 'complete' | 'partial';

function sameFile(a: W5CaptureFile, b: W5CaptureFile): boolean {
  if (a.kind !== b.kind) return false;
  if (!('workspaceId' in a)) return true;
  return 'workspaceId' in b && a.workspaceId === b.workspaceId;
}

function resourceKey(resource: W5Resource): string {
  switch (resource.kind) {
    case 'workspaces':
      return 'workspaces';
    case 'workspace':
      return `workspace:${resource.workspaceId}`;
    case 'worktrees':
      return `worktrees:${resource.workspaceId}`;
    case 'worktree':
      return `worktree:${resource.workspaceId}/${resource.worktreeId}`;
  }
}

export function w5ResourceDependencies(
  resource: W5Resource,
): readonly W5CaptureFile[] {
  switch (resource.kind) {
    case 'workspaces':
      return [{ kind: 'index' }];
    case 'workspace':
      return [
        { kind: 'index' },
        { kind: 'manifest', workspaceId: resource.workspaceId },
      ];
    case 'worktrees':
    case 'worktree':
      return [{ kind: 'worktrees', workspaceId: resource.workspaceId }];
  }
}

const fileProvenanceMemo = new WeakMap<
  W5CaptureResult,
  Map<string, W5FileProvenance>
>();
const rowCountMemo = new WeakMap<
  W5FileImage,
  ReadonlyMap<string, number> | null
>();
const fingerprintMemo = new WeakMap<object, string>();

function hasFixedBytes(image: { readonly base64: string }): boolean {
  const prototype: unknown = Object.getPrototypeOf(image);
  const field = Object.getOwnPropertyDescriptor(image, 'base64');
  return (
    (prototype === Object.prototype || prototype === null) &&
    Object.isFrozen(image) &&
    field !== undefined &&
    'value' in field
  );
}

function imageFingerprint(image: { readonly base64: string }): string {
  const fixed = hasFixedBytes(image);
  const known = fixed ? fingerprintMemo.get(image) : undefined;
  if (known !== undefined) return known;
  const fingerprint = createHash('sha256')
    .update(Buffer.from(image.base64, 'base64'))
    .digest('hex');
  if (fixed) fingerprintMemo.set(image, fingerprint);
  return fingerprint;
}

export function classifyW5FileProvenance(
  capture: W5CaptureResult,
  file: W5CaptureFile,
): W5FileProvenance {
  if (!Object.isFrozen(capture)) return classifyUncached(capture, file);
  const memo =
    fileProvenanceMemo.get(capture) ?? new Map<string, W5FileProvenance>();
  fileProvenanceMemo.set(capture, memo);
  const key = resourceFileKey(file);
  const known = memo.get(key);
  if (known) return known;
  const provenance = Object.freeze(classifyUncached(capture, file));
  memo.set(key, provenance);
  return provenance;
}

function resourceFileKey(file: W5CaptureFile): string {
  return 'workspaceId' in file ? `${file.kind}:${file.workspaceId}` : file.kind;
}

function classifyUncached(
  capture: W5CaptureResult,
  file: W5CaptureFile,
): W5FileProvenance {
  const unverified = (reason: W5FileUnverifiedReason): W5FileProvenance => ({
    status: 'unverified',
    reason,
  });
  const image = capture.files.find((entry) => sameFile(entry, file));
  if (!image) return unverified('not-captured');
  const chain = capture.log.chains.find((entry) => sameFile(entry.file, file));
  if (!chain) return unverified('evidence-unavailable');
  if (image.state === 'unreadable') return unverified('unreadable');
  if (capture.log.retainedCommits !== capture.log.commitId)
    return unverified('abandoned-history');
  const decisions = capture.log.files.filter((row) => sameFile(row.file, file));
  if (decisions.some((row) => row.state !== 'applied'))
    return unverified('pending');
  if (chain.decisions === 0) return unverified('untracked');
  const latest = decisions[decisions.length - 1];
  if (!latest) return unverified('evidence-unavailable');
  const fingerprint =
    image.state === 'present' ? imageFingerprint(image) : null;
  if (fingerprint !== latest.newFingerprint) return unverified('diverged');
  if (!chain.startsAbsent) return unverified('pre-log');
  if (chain.discontinuities > 0) return unverified('foreign-preimage');
  return { status: 'canonical', fingerprint };
}

function imageRows(
  image: W5FileImage | undefined,
  key: 'workspaces' | 'worktrees',
): readonly unknown[] | undefined {
  if (image?.state === 'absent') return [];
  if (image?.state !== 'present') return undefined;
  try {
    const document: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(
        Buffer.from(image.base64, 'base64'),
      ),
    );
    if (!isRecord(document)) return undefined;
    const rows: unknown = document[key];
    return Array.isArray(rows) ? Array.from<unknown>(rows) : [];
  } catch {
    return undefined;
  }
}

function rowOccurrences(
  capture: W5CaptureResult,
  resource: W5Resource,
): number | undefined {
  if (resource.kind !== 'workspace' && resource.kind !== 'worktree') return 1;
  const file: W5CaptureFile =
    resource.kind === 'workspace'
      ? { kind: 'index' }
      : { kind: 'worktrees', workspaceId: resource.workspaceId };
  const id =
    resource.kind === 'workspace' ? resource.workspaceId : resource.worktreeId;
  const image = capture.files.find((entry) => sameFile(entry, file));
  const counts = image
    ? rowIdCounts(
        image,
        resource.kind === 'workspace'
          ? { key: 'workspaces' }
          : { key: 'worktrees', workspaceId: resource.workspaceId },
      )
    : null;
  return counts ? (counts.get(id) ?? 0) : undefined;
}

function rowIdCounts(
  image: W5FileImage,
  rowKind: { key: 'workspaces' } | { key: 'worktrees'; workspaceId: string },
): ReadonlyMap<string, number> | null {
  const key = rowKind.key;
  const frozen = Object.isFrozen(image);
  const known = frozen ? rowCountMemo.get(image) : undefined;
  if (known !== undefined) return known;
  const rows = imageRows(image, key);
  let counts: Map<string, number> | null = null;
  if (rows !== undefined) {
    counts = new Map();
    for (const row of rows) {
      const id = !isRecord(row)
        ? undefined
        : rowKind.key === 'worktrees'
          ? worktreeRowUuid(rowKind.workspaceId, row)
          : row.id;
      if (typeof id === 'string') counts.set(id, (counts.get(id) ?? 0) + 1);
    }
  }
  if (frozen) rowCountMemo.set(image, counts);
  return counts;
}

export function classifyW5RevisionEligibility(
  capture: W5CaptureResult,
  resource: W5Resource,
  projection: W5ProjectionCompleteness,
): W5RevisionEligibility {
  if (capture.log.unresolvedCommits > 0)
    return { status: 'unverified', reason: 'pending' };
  for (const file of w5ResourceDependencies(resource)) {
    const provenance = classifyW5FileProvenance(capture, file);
    if (provenance.status === 'unverified') return provenance;
  }
  if (projection !== 'complete')
    return { status: 'unverified', reason: 'projection-incomplete' };
  const rows = rowOccurrences(capture, resource);
  if (rows === undefined)
    return { status: 'unverified', reason: 'evidence-unavailable' };
  if (rows > 1) return { status: 'unverified', reason: 'duplicate-row' };
  const key = resourceKey(resource);
  const revision = Object.prototype.hasOwnProperty.call(
    capture.log.revisions,
    key,
  )
    ? capture.log.revisions[key]
    : undefined;
  return revision === undefined || revision < 1
    ? { status: 'unverified', reason: 'no-revision' }
    : { status: 'eligible', revision };
}

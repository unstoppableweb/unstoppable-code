import { readFile, readdir, stat } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { HookTriggerName } from '@canopy/protocol/hook-triggers';
import {
  WORKSPACE_ROOT_REPO_ID,
  WORKSPACE_ROOT_REPO_NAME,
} from '@canopy/protocol';
import type { UsageRepoScope } from '@canopy/protocol/observability';
import {
  type GitHubCheckSnapshot,
  type GitHubMergeConflictSnapshot,
  type PersistedPrSnapshotFileV1,
  type PrMergeQueueSnapshot,
  type PrTrackingStateFile,
  SINGLE_REPO_USAGE_REPO_ID,
} from '@canopy/protocol/github-pr-state';
import {
  currentRenameRetryExhaustedSeq,
  waitForWindowsRenameRetry,
} from '../../rename-replacing';
import { PrPollerStaleReadError } from '../pr-poller-guard';
import {
  withoutPrStateWriteGuard,
  withPrStateWriteGuard,
} from '../pr-state-store';
import {
  getExecutionObservabilityIngest,
  getGitHubPrStateDir,
  getWorktreeDataDir,
  interpretPrMergeQueueHookSample,
  logMainProcessWarn,
  mkdir,
  promote,
  readPrMergeQueueSnapshot,
  rename,
  renamePlatform,
  renameSleep,
  rm,
  writeFile,
} from './host';

const PROJECT_REPO_STORAGE_KEY = 'project-root';
const MERGED_PR_CATCH_UP_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_PREVIEW_INDEX_LOCATIONS = 500;
const MAX_PREVIEW_LOOKUP_LOCATIONS = 1024;
const MAX_PREVIEW_LOOKUP_READS = 2048;
const PREVIEW_LOOKUP_TIMEOUT_MS = 500;

interface PreviewLookupBudget {
  signal: AbortSignal;
  remainingReads: number;
}

function usePreviewRead(budget: PreviewLookupBudget): void {
  budget.signal.throwIfAborted();
  if (budget.remainingReads-- <= 0)
    throw new Error('Preview lookup work budget exhausted');
}

function isMissingPreviewFile(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'ENOENT'
  );
}

interface PrSnapshotLocation {
  projectId: string;
  worktreeId: string;
  repoStorageKey?: string;
}

interface PrPreviewIndexEntry {
  location: Required<PrSnapshotLocation>;
  credentialScope: string;
  owner: string;
  repository: string;
  number: number;
  capturedAt: number;
}

interface PreviewWorktreeScan {
  promise: Promise<void>;
  complete: boolean;
}

const previewSnapshots = new Map<string, PrPreviewIndexEntry | null>();
const scannedWorktrees = new Map<string, PreviewWorktreeScan>();
const previewLookups = new Map<string, PrPreviewIndexEntry | null>();
const pendingPreviewLookups = new Map<
  string,
  Promise<PrPreviewIndexEntry | null>
>();
const pendingRepositoryDirectories = new Map<string, Promise<string[]>>();
let acceptedWriterRevision = 0;

export function resetPrPreviewIndexForTests(): void {
  previewLookups.clear();
  previewSnapshots.clear();
  scannedWorktrees.clear();
  pendingPreviewLookups.clear();
  pendingRepositoryDirectories.clear();
  acceptedWriterRevision += 1;
}

function invalidatePreviewLookups(
  snapshot: PersistedPrSnapshotFileV1 | null,
): void {
  acceptedWriterRevision += 1;
  pendingPreviewLookups.clear();
  if (!snapshot?.credentialScope) return;
  const targetPrefix = JSON.stringify([
    snapshot.credentialScope,
    snapshot.repository.owner.toLowerCase(),
    snapshot.repository.name.toLowerCase(),
    snapshot.pr.number,
  ]).slice(0, -1);
  for (const key of Array.from(previewLookups.keys())) {
    if (key.startsWith(`${targetPrefix},`)) previewLookups.delete(key);
  }
}

function previewLocationKey(location: Required<PrSnapshotLocation>): string {
  return `${location.projectId}\0${location.worktreeId}\0${location.repoStorageKey}`;
}

function rememberPreviewSnapshot(
  location: Required<PrSnapshotLocation>,
  snapshot: PersistedPrSnapshotFileV1 | null,
): void {
  const key = previewLocationKey(location);
  previewSnapshots.delete(key);
  const capturedAt = Date.parse(snapshot?.capturedAt ?? '');
  previewSnapshots.set(
    key,
    snapshot?.credentialScope && Number.isFinite(capturedAt)
      ? {
          location,
          credentialScope: snapshot.credentialScope,
          owner: snapshot.repository.owner.toLowerCase(),
          repository: snapshot.repository.name.toLowerCase(),
          number: snapshot.pr.number,
          capturedAt,
        }
      : null,
  );
  while (previewSnapshots.size > MAX_PREVIEW_INDEX_LOCATIONS) {
    const oldest = previewSnapshots.keys().next().value;
    if (oldest === undefined) break;
    previewSnapshots.delete(oldest);
    const worktreeKey = oldest.slice(0, oldest.lastIndexOf('\0'));
    const scan = scannedWorktrees.get(worktreeKey);
    if (scan) scan.complete = false;
  }
}

async function loadPreviewLocation(
  location: Required<PrSnapshotLocation>,
  budget: PreviewLookupBudget,
): Promise<void> {
  budget.signal.throwIfAborted();
  const key = previewLocationKey(location);
  if (previewSnapshots.has(key)) return;
  usePreviewRead(budget);
  const snapshot = await readSnapshotFile(
    getCurrentSnapshotFilePath(
      location.projectId,
      location.worktreeId,
      location.repoStorageKey,
    ),
    budget.signal,
  );
  budget.signal.throwIfAborted();
  if (!previewSnapshots.has(key)) rememberPreviewSnapshot(location, snapshot);
}

function matchesPreviewTarget(
  snapshot: PersistedPrSnapshotFileV1 | null,
  target: { owner: string; repository: string; number: number },
  credentialScope: string,
): snapshot is PersistedPrSnapshotFileV1 {
  return (
    snapshot?.credentialScope === credentialScope &&
    snapshot.credentialScope.length > 0 &&
    snapshot.repository.owner.toLowerCase() === target.owner &&
    snapshot.repository.name.toLowerCase() === target.repository &&
    snapshot.pr.number === target.number &&
    Number.isFinite(Date.parse(snapshot.capturedAt))
  );
}

function rememberPreviewLookup(
  key: string,
  entry: PrPreviewIndexEntry | null,
): void {
  previewLookups.delete(key);
  previewLookups.set(key, entry);
  while (previewLookups.size > MAX_PREVIEW_INDEX_LOCATIONS) {
    const oldest = previewLookups.keys().next().value;
    if (oldest === undefined) break;
    previewLookups.delete(oldest);
  }
}

async function listPreviewRepositories(
  location: PrSnapshotLocation,
  budget: PreviewLookupBudget,
): Promise<string[]> {
  const key = `${location.projectId}\0${location.worktreeId}`;
  let pending = pendingRepositoryDirectories.get(key);
  if (!pending) {
    if (pendingRepositoryDirectories.size >= MAX_PREVIEW_INDEX_LOCATIONS)
      throw new Error('Preview directory read capacity exhausted');
    usePreviewRead(budget);
    pending = readdir(
      join(
        getWorktreeDataDir(location.projectId, location.worktreeId),
        'github-pr',
      ),
      { withFileTypes: true },
    )
      .then((entries) => {
        budget.signal.throwIfAborted();
        if (entries.length > MAX_PREVIEW_LOOKUP_READS)
          throw new Error('Preview repository inventory exceeds lookup budget');
        return entries
          .filter(
            (entry) =>
              entry.isDirectory() && /^[a-zA-Z0-9_-]+$/.test(entry.name),
          )
          .map((entry) => entry.name);
      })
      .catch((error: unknown) => {
        if (isMissingPreviewFile(error)) return [];
        throw error;
      });
    pendingRepositoryDirectories.set(key, pending);
  }
  try {
    const repositories = await pending;
    budget.signal.throwIfAborted();
    return repositories;
  } finally {
    if (pendingRepositoryDirectories.get(key) === pending) {
      pendingRepositoryDirectories.delete(key);
    }
  }
}

async function scanPreviewWorktree(
  location: PrSnapshotLocation,
  budget: PreviewLookupBudget,
): Promise<void> {
  const key = `${location.projectId}\0${location.worktreeId}`;
  let scan = scannedWorktrees.get(key);
  if (!scan) {
    const current: PreviewWorktreeScan = {
      complete: true,
      promise: Promise.resolve(),
    };
    const forget = (): void => {
      if (scannedWorktrees.get(key) === current) scannedWorktrees.delete(key);
    };
    budget.signal.addEventListener('abort', forget, { once: true });
    current.promise = (async (): Promise<void> => {
      const repoStorageKeys = await listPreviewRepositories(location, budget);
      for (const repoStorageKey of repoStorageKeys) {
        await loadPreviewLocation({ ...location, repoStorageKey }, budget);
      }
    })()
      .catch((error: unknown) => {
        forget();
        throw error;
      })
      .finally(() => budget.signal.removeEventListener('abort', forget));
    scan = current;
    scannedWorktrees.set(key, scan);
    while (scannedWorktrees.size > MAX_PREVIEW_INDEX_LOCATIONS) {
      const oldest = scannedWorktrees.keys().next().value;
      if (oldest === undefined) break;
      scannedWorktrees.delete(oldest);
    }
  }
  await scan.promise;
  budget.signal.throwIfAborted();
}

async function discoverPreviewLookup(
  target: { owner: string; repository: string; number: number },
  credentialScope: string,
  locations: readonly PrSnapshotLocation[],
  budget: PreviewLookupBudget,
): Promise<PrPreviewIndexEntry | null> {
  const allowedWorktrees = new Set<string>();
  const allowedLocations = new Set<string>();
  for (const location of locations) {
    if (location.repoStorageKey) {
      const concrete = {
        ...location,
        repoStorageKey: location.repoStorageKey,
      };
      allowedLocations.add(previewLocationKey(concrete));
      await loadPreviewLocation(concrete, budget);
    } else {
      allowedWorktrees.add(`${location.projectId}\0${location.worktreeId}`);
      await scanPreviewWorktree(location, budget);
    }
  }
  let newest: PrPreviewIndexEntry | null = null;
  for (const [locationKey, entry] of Array.from(previewSnapshots)) {
    if (
      !allowedLocations.has(locationKey) &&
      !allowedWorktrees.has(locationKey.slice(0, locationKey.lastIndexOf('\0')))
    ) {
      continue;
    }
    if (
      entry?.credentialScope !== credentialScope ||
      entry.owner !== target.owner ||
      entry.repository !== target.repository ||
      entry.number !== target.number
    ) {
      continue;
    }
    if (!newest || entry.capturedAt > newest.capturedAt) newest = entry;
  }
  for (const location of locations) {
    const worktreeKey = `${location.projectId}\0${location.worktreeId}`;
    if (
      !location.repoStorageKey &&
      scannedWorktrees.get(worktreeKey)?.complete
    ) {
      continue;
    }
    const repoStorageKeys = location.repoStorageKey
      ? previewSnapshots.has(
          previewLocationKey({
            ...location,
            repoStorageKey: location.repoStorageKey,
          }),
        )
        ? []
        : [location.repoStorageKey]
      : await listPreviewRepositories(location, budget);
    for (const repoStorageKey of repoStorageKeys) {
      usePreviewRead(budget);
      const snapshot = await readSnapshotFile(
        getCurrentSnapshotFilePath(
          location.projectId,
          location.worktreeId,
          repoStorageKey,
        ),
        budget.signal,
      );
      budget.signal.throwIfAborted();
      if (!matchesPreviewTarget(snapshot, target, credentialScope)) continue;
      const capturedAt = Date.parse(snapshot.capturedAt);
      if (!newest || capturedAt > newest.capturedAt) {
        newest = {
          location: { ...location, repoStorageKey },
          credentialScope,
          owner: target.owner,
          repository: target.repository,
          number: target.number,
          capturedAt,
        };
      }
    }
  }
  return newest;
}

export async function findTrackedPrSnapshot(
  target: { owner: string; repository: string; number: number },
  credentialScope: string,
  locations: readonly PrSnapshotLocation[],
): Promise<PersistedPrSnapshotFileV1 | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, PREVIEW_LOOKUP_TIMEOUT_MS);
  });
  try {
    return await Promise.race([
      lookupTrackedPrSnapshot(target, credentialScope, locations, {
        signal: controller.signal,
        remainingReads: MAX_PREVIEW_LOOKUP_READS,
      }).catch(() => null),
      expired,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    controller.abort();
  }
}

async function lookupTrackedPrSnapshot(
  target: { owner: string; repository: string; number: number },
  credentialScope: string,
  locations: readonly PrSnapshotLocation[],
  budget: PreviewLookupBudget,
): Promise<PersistedPrSnapshotFileV1 | null> {
  if (locations.length > MAX_PREVIEW_LOOKUP_LOCATIONS) {
    const revision = acceptedWriterRevision;
    let newest: PrPreviewIndexEntry | null = null;
    for (const entry of Array.from(previewSnapshots.values())) {
      if (
        !entry ||
        entry.credentialScope !== credentialScope ||
        entry.owner !== target.owner ||
        entry.repository !== target.repository ||
        entry.number !== target.number
      )
        continue;
      if (
        !locations.some(
          (location) =>
            location.projectId === entry.location.projectId &&
            location.worktreeId === entry.location.worktreeId &&
            (!location.repoStorageKey ||
              location.repoStorageKey === entry.location.repoStorageKey),
        )
      )
        continue;
      if (!newest || entry.capturedAt > newest.capturedAt) newest = entry;
    }
    if (!newest) return null;
    usePreviewRead(budget);
    const snapshot = await readSnapshotFile(
      getCurrentSnapshotFilePath(
        newest.location.projectId,
        newest.location.worktreeId,
        newest.location.repoStorageKey,
      ),
      budget.signal,
    );
    budget.signal.throwIfAborted();
    return revision === acceptedWriterRevision &&
      matchesPreviewTarget(snapshot, target, credentialScope) &&
      Date.parse(snapshot.capturedAt) === newest.capturedAt
      ? snapshot
      : null;
  }
  const inventory = createHash('sha256');
  for (const location of locations) {
    inventory.update(
      JSON.stringify([
        location.projectId,
        location.worktreeId,
        location.repoStorageKey ?? null,
      ]),
    );
  }
  const key = JSON.stringify([
    credentialScope,
    target.owner,
    target.repository,
    target.number,
    inventory.digest('hex'),
  ]);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const revision = acceptedWriterRevision;
    let entry = previewLookups.get(key);
    if (entry === undefined) {
      let pending = pendingPreviewLookups.get(key);
      if (!pending) {
        const forget = (): void => {
          if (pendingPreviewLookups.get(key) === pending)
            pendingPreviewLookups.delete(key);
        };
        budget.signal.addEventListener('abort', forget, { once: true });
        pending = discoverPreviewLookup(
          target,
          credentialScope,
          locations,
          budget,
        ).finally(() => budget.signal.removeEventListener('abort', forget));
        pendingPreviewLookups.set(key, pending);
        while (pendingPreviewLookups.size > MAX_PREVIEW_INDEX_LOCATIONS) {
          const oldest = pendingPreviewLookups.keys().next().value;
          if (oldest === undefined) break;
          pendingPreviewLookups.delete(oldest);
        }
      }
      try {
        entry = await pending;
        budget.signal.throwIfAborted();
      } finally {
        if (pendingPreviewLookups.get(key) === pending) {
          pendingPreviewLookups.delete(key);
        }
      }
      if (revision !== acceptedWriterRevision) continue;
      rememberPreviewLookup(key, entry);
    }
    if (!entry) return null;
    usePreviewRead(budget);
    const snapshot = await readSnapshotFile(
      getCurrentSnapshotFilePath(
        entry.location.projectId,
        entry.location.worktreeId,
        entry.location.repoStorageKey,
      ),
      budget.signal,
    );
    budget.signal.throwIfAborted();
    if (revision !== acceptedWriterRevision) continue;
    if (
      matchesPreviewTarget(snapshot, target, credentialScope) &&
      Date.parse(snapshot.capturedAt) === entry.capturedAt
    ) {
      return snapshot;
    }
    previewLookups.delete(key);
  }
  return null;
}

function getStateFilePath(
  projectId: string,
  worktreeId: string,
  repoStorageKey: string,
): string {
  return join(
    getGitHubPrStateDir(projectId, worktreeId, repoStorageKey),
    'state.json',
  );
}

function getCurrentSnapshotFilePath(
  projectId: string,
  worktreeId: string,
  repoStorageKey: string,
): string {
  return join(
    getGitHubPrStateDir(projectId, worktreeId, repoStorageKey),
    'current.json',
  );
}

function getUsageRepoScopeFromStorageKey(args: {
  projectId: string;
  worktreeId: string;
  repoStorageKey: string;
  snapshot: PersistedPrSnapshotFileV1;
}): UsageRepoScope {
  const repoId =
    args.repoStorageKey === PROJECT_REPO_STORAGE_KEY
      ? SINGLE_REPO_USAGE_REPO_ID
      : args.repoStorageKey === WORKSPACE_ROOT_REPO_ID
        ? WORKSPACE_ROOT_REPO_ID
        : args.repoStorageKey;
  const repoLabel =
    repoId === WORKSPACE_ROOT_REPO_ID
      ? WORKSPACE_ROOT_REPO_NAME
      : args.snapshot.repository.name;
  return {
    workspaceId: args.projectId,
    worktreeId: args.worktreeId,
    repoId,
    repoLabel,
  };
}

function getPreviousSnapshotFilePath(
  projectId: string,
  worktreeId: string,
  repoStorageKey: string,
): string {
  return join(
    getGitHubPrStateDir(projectId, worktreeId, repoStorageKey),
    'previous.json',
  );
}

export function getProjectRepoStorageKey(): string {
  return PROJECT_REPO_STORAGE_KEY;
}

export function getWorkspaceRootRepoStorageKey(): string {
  return WORKSPACE_ROOT_REPO_ID;
}

export function getWorkspaceRepoStorageKey(repoId: string): string {
  return repoId;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type TrackingState = PrTrackingStateFile & { pendingRetarget?: unknown };

function isTrackingStateFile(value: unknown): value is TrackingState {
  if (!isRecord(value) || !isRecord(value.snapshotCompleteness)) {
    return false;
  }

  return (
    value.version === 1 &&
    typeof value.branchName === 'string' &&
    typeof value.syncedAt === 'string' &&
    (value.currentPrId === null || typeof value.currentPrId === 'number') &&
    typeof value.snapshotCompleteness.includesComments === 'boolean' &&
    typeof value.snapshotCompleteness.includesReviews === 'boolean' &&
    typeof value.snapshotCompleteness.includesReviewComments === 'boolean'
  );
}

function isSnapshot(value: unknown): value is PersistedPrSnapshotFileV1 {
  if (!isRecord(value) || !isRecord(value.repository) || !isRecord(value.pr)) {
    return false;
  }

  return (
    value.version === 1 &&
    value.provider === 'github' &&
    typeof value.capturedAt === 'string' &&
    typeof value.includesComments === 'boolean' &&
    typeof value.includesReviews === 'boolean' &&
    typeof value.includesReviewComments === 'boolean' &&
    typeof value.repository.owner === 'string' &&
    typeof value.repository.name === 'string' &&
    typeof value.pr.id === 'number' &&
    typeof value.pr.number === 'number'
  );
}

function withMergeQueue(
  snapshot: PersistedPrSnapshotFileV1,
  mergeQueue: PrMergeQueueSnapshot | undefined,
): PersistedPrSnapshotFileV1 {
  const next: PersistedPrSnapshotFileV1 = { ...snapshot };
  if (mergeQueue) next.mergeQueue = mergeQueue;
  else delete next.mergeQueue;
  return next;
}

function withMergeConflicts(
  snapshot: PersistedPrSnapshotFileV1,
  mergeConflicts: GitHubMergeConflictSnapshot | undefined,
): PersistedPrSnapshotFileV1 {
  const next: PersistedPrSnapshotFileV1 = { ...snapshot };
  if (mergeConflicts) next.mergeConflicts = mergeConflicts;
  else delete next.mergeConflicts;
  return next;
}

async function readSnapshotFile(
  filePath: string,
  signal?: AbortSignal,
  strict = false,
): Promise<PersistedPrSnapshotFileV1 | null> {
  const snapshot = await readJsonFile(filePath, isSnapshot, signal, strict);
  if (strict && snapshot) {
    const { owner, name, fullName } = snapshot.repository;
    if (
      !Number.isSafeInteger(snapshot.pr.number) ||
      snapshot.pr.number <= 0 ||
      !owner.trim() ||
      !name.trim() ||
      typeof fullName !== 'string' ||
      /\s/.test(fullName) ||
      fullName.toLowerCase() !== `${owner}/${name}`.toLowerCase()
    )
      throw new Error('Invalid tracked pull request identity.');
  }
  return snapshot && snapshot.mergeQueue !== undefined
    ? withMergeQueue(snapshot, readPrMergeQueueSnapshot(snapshot.mergeQueue))
    : snapshot;
}

async function readJsonFile<T>(
  filePath: string,
  isExpected: (value: unknown) => value is T,
  signal?: AbortSignal,
  strict = false,
): Promise<T | null> {
  try {
    const raw = signal
      ? await readFile(filePath, { encoding: 'utf8', signal })
      : await readFile(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (isExpected(parsed)) return parsed;
    if (strict) throw new Error('Invalid PR tracking data.');
    return null;
  } catch (error) {
    if (
      !isMissingPreviewFile(error) &&
      (strict || (signal && !(error instanceof SyntaxError)))
    )
      throw error;
    return null;
  }
}

async function writeSnapshotFile(
  filePath: string,
  snapshot: PersistedPrSnapshotFileV1 | null,
): Promise<void> {
  if (!snapshot) {
    await rm(filePath, { force: true });
    return;
  }

  await writeFile(filePath, JSON.stringify(snapshot, null, 2), 'utf8');
}

function areRelevantLabelsEqual(
  left: PersistedPrSnapshotFileV1,
  right: PersistedPrSnapshotFileV1,
): boolean {
  const leftLabels = left.pr.labels.map((label) => `${label.id}:${label.name}`);
  const rightLabels = right.pr.labels.map(
    (label) => `${label.id}:${label.name}`,
  );
  return JSON.stringify(leftLabels) === JSON.stringify(rightLabels);
}

function extractIssueCommentSignature(
  snapshot: PersistedPrSnapshotFileV1,
): string[] {
  return snapshot.issueComments.map((comment) =>
    JSON.stringify({
      id: comment.id,
      body: comment.body,
      updatedAt: comment.updatedAt,
      authorAssociation: comment.authorAssociation,
    }),
  );
}

function extractReviewSignature(snapshot: PersistedPrSnapshotFileV1): string[] {
  return snapshot.reviews.map((review) =>
    JSON.stringify({
      id: review.id,
      state: review.state,
      body: review.body,
      submittedAt: review.submittedAt,
      commitId: review.commitId,
    }),
  );
}

function extractReviewCommentSignature(
  snapshot: PersistedPrSnapshotFileV1,
): string[] {
  return snapshot.reviewComments.map((comment) =>
    JSON.stringify({
      id: comment.id,
      body: comment.body,
      updatedAt: comment.updatedAt,
      line: comment.line,
      path: comment.path,
      inReplyToId: comment.inReplyToId,
      pullRequestReviewId: comment.pullRequestReviewId,
    }),
  );
}

function hasCommentDiff(
  previous: PersistedPrSnapshotFileV1,
  current: PersistedPrSnapshotFileV1,
): boolean {
  if (!previous.includesComments || !current.includesComments) {
    return false;
  }
  if (!previous.includesReviews || !current.includesReviews) {
    return false;
  }
  if (!previous.includesReviewComments || !current.includesReviewComments) {
    return false;
  }

  return (
    JSON.stringify(extractIssueCommentSignature(previous)) !==
      JSON.stringify(extractIssueCommentSignature(current)) ||
    JSON.stringify(extractReviewSignature(previous)) !==
      JSON.stringify(extractReviewSignature(current)) ||
    JSON.stringify(extractReviewCommentSignature(previous)) !==
      JSON.stringify(extractReviewCommentSignature(current))
  );
}

function isNewReviewSubmission(args: {
  reviewId: number;
  reviewState: string;
  reviewBody: string;
  currentSnapshot: PersistedPrSnapshotFileV1;
}): boolean {
  if (args.reviewState !== 'COMMENTED') {
    return true;
  }

  if (args.reviewBody.trim().length > 0) {
    return true;
  }

  return hasTopLevelInlineCommentForReview({
    reviewId: args.reviewId,
    currentSnapshot: args.currentSnapshot,
  });
}

function hasTopLevelInlineCommentForReview(args: {
  reviewId: number;
  currentSnapshot: PersistedPrSnapshotFileV1;
}): boolean {
  if (!args.currentSnapshot.includesReviewComments) {
    return false;
  }

  return args.currentSnapshot.reviewComments.some(
    (comment) =>
      comment.pullRequestReviewId === args.reviewId &&
      comment.inReplyToId === null,
  );
}

function getNewSubmittedReviewIds(
  previous: PersistedPrSnapshotFileV1,
  current: PersistedPrSnapshotFileV1,
): number[] {
  if (!previous.includesReviews || !current.includesReviews) {
    return [];
  }

  const previousReviewIds = new Set(
    previous.reviews.map((review) => review.id),
  );

  return current.reviews
    .filter(
      (review) =>
        !previousReviewIds.has(review.id) &&
        isNewReviewSubmission({
          reviewId: review.id,
          reviewState: review.state,
          reviewBody: review.body,
          currentSnapshot: current,
        }),
    )
    .map((review) => review.id);
}

function hasNewReviewWithInlineComments(args: {
  reviewIds: number[];
  currentSnapshot: PersistedPrSnapshotFileV1;
}): boolean {
  return args.reviewIds.some((reviewId) =>
    hasTopLevelInlineCommentForReview({
      reviewId,
      currentSnapshot: args.currentSnapshot,
    }),
  );
}

function hasCommentBaselineReset(args: {
  previousCompleteness: {
    includesComments: boolean;
    includesReviews: boolean;
    includesReviewComments: boolean;
  };
  currentSnapshot: PersistedPrSnapshotFileV1;
}): boolean {
  const previousWasComplete =
    args.previousCompleteness.includesComments &&
    args.previousCompleteness.includesReviews &&
    args.previousCompleteness.includesReviewComments;
  const currentIsComplete =
    args.currentSnapshot.includesComments &&
    args.currentSnapshot.includesReviews &&
    args.currentSnapshot.includesReviewComments;
  return !previousWasComplete && currentIsComplete;
}

const SUCCESSFUL_CHECK_CONCLUSIONS = new Set(['success']);
const PASS_ALL_CHECK_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);
const FAILING_CHECK_CONCLUSIONS = new Set([
  'failure',
  'timed_out',
  'cancelled',
  'startup_failure',
]);

function getSnapshotChecks(
  snapshot: PersistedPrSnapshotFileV1 | null,
): GitHubCheckSnapshot[] {
  if (!snapshot?.checks || !Array.isArray(snapshot.checks.items)) {
    return [];
  }

  return snapshot.checks.items;
}

function getCheckIdentity(check: GitHubCheckSnapshot): string {
  return `${check.appSlug ?? check.appName ?? ''}\0${check.name}`;
}

function getCheckConclusion(check: GitHubCheckSnapshot): string | null {
  return typeof check.conclusion === 'string' ? check.conclusion : null;
}

function getCheckRawStatus(check: GitHubCheckSnapshot): string | null {
  return typeof check.rawStatus === 'string' ? check.rawStatus : null;
}

function isSuccessfulCheck(check: GitHubCheckSnapshot): boolean {
  const conclusion = getCheckConclusion(check);
  if (conclusion !== null) {
    return SUCCESSFUL_CHECK_CONCLUSIONS.has(conclusion);
  }

  return check.status === 'passing';
}

export function isFailingCheck(check: GitHubCheckSnapshot): boolean {
  const conclusion = getCheckConclusion(check);
  if (conclusion !== null) {
    return FAILING_CHECK_CONCLUSIONS.has(conclusion);
  }

  return check.status === 'failing';
}

function isTerminalCheck(check: GitHubCheckSnapshot): boolean {
  const rawStatus = getCheckRawStatus(check);
  if (rawStatus !== null) {
    return rawStatus === 'completed';
  }

  return check.status !== 'pending' && check.status !== 'none';
}

function isPassAllEligibleCheck(check: GitHubCheckSnapshot): boolean {
  const conclusion = getCheckConclusion(check);
  if (conclusion !== null) {
    return PASS_ALL_CHECK_CONCLUSIONS.has(conclusion);
  }

  return check.status === 'passing' || check.status === 'neutral';
}

function buildCheckMap(
  snapshot: PersistedPrSnapshotFileV1 | null,
): Map<string, GitHubCheckSnapshot> {
  return new Map(
    getSnapshotChecks(snapshot).map((check): [string, GitHubCheckSnapshot] => [
      getCheckIdentity(check),
      check,
    ]),
  );
}

function hasNewCheckMatch(args: {
  previousSnapshot: PersistedPrSnapshotFileV1 | null;
  currentSnapshot: PersistedPrSnapshotFileV1;
  matches: (check: GitHubCheckSnapshot) => boolean;
}): boolean {
  const previousChecksByIdentity = buildCheckMap(args.previousSnapshot);

  for (const check of getSnapshotChecks(args.currentSnapshot)) {
    if (!args.matches(check)) {
      continue;
    }

    const previousCheck = previousChecksByIdentity.get(getCheckIdentity(check));
    if (!previousCheck || !args.matches(previousCheck)) {
      return true;
    }
  }

  return false;
}

function haveAllChecksPassed(
  snapshot: PersistedPrSnapshotFileV1 | null,
): boolean {
  const checks = getSnapshotChecks(snapshot);
  return checks.length > 0 && checks.every(isPassAllEligibleCheck);
}

function haveAllChecksFinished(
  snapshot: PersistedPrSnapshotFileV1 | null,
): boolean {
  const checks = getSnapshotChecks(snapshot);
  return checks.length > 0 && checks.every(isTerminalCheck);
}

function haveAllChecksFinishedWithFailures(
  snapshot: PersistedPrSnapshotFileV1 | null,
): boolean {
  const checks = getSnapshotChecks(snapshot);
  return (
    checks.length > 0 &&
    checks.every(isTerminalCheck) &&
    checks.some(isFailingCheck)
  );
}

function buildFinishedCheckSetSignature(
  snapshot: PersistedPrSnapshotFileV1 | null,
): string {
  const checks = getSnapshotChecks(snapshot)
    .map((check) => ({
      identity: getCheckIdentity(check),
      id: check.id,
      status: check.status,
      rawStatus: check.rawStatus,
      conclusion: check.conclusion,
      startedAt: check.startedAt,
      completedAt: check.completedAt,
    }))
    .sort((left, right) => {
      const identityComparison = left.identity.localeCompare(right.identity);
      if (identityComparison !== 0) {
        return identityComparison;
      }
      return String(left.id).localeCompare(String(right.id));
    });

  return JSON.stringify({
    headSha: snapshot?.checks?.headSha ?? null,
    checks,
  });
}

function hasNewFinishedCheckSet(args: {
  previousSnapshot: PersistedPrSnapshotFileV1 | null;
  currentSnapshot: PersistedPrSnapshotFileV1;
}): boolean {
  if (!haveAllChecksFinished(args.currentSnapshot)) {
    return false;
  }
  if (!haveAllChecksFinished(args.previousSnapshot)) {
    return true;
  }

  return (
    buildFinishedCheckSetSignature(args.previousSnapshot) !==
    buildFinishedCheckSetSignature(args.currentSnapshot)
  );
}

function hasMergeConflicts(
  snapshot: PersistedPrSnapshotFileV1 | null,
): boolean {
  if (
    !snapshot ||
    (snapshot.pr.state !== 'open' && snapshot.pr.state !== 'draft') ||
    snapshot.pr.closedAt !== null ||
    snapshot.pr.mergedAt !== null
  ) {
    return false;
  }
  return snapshot.mergeConflicts?.hasConflicts === true;
}

function collectCheckAndConflictTriggers(args: {
  previousSnapshot: PersistedPrSnapshotFileV1 | null;
  currentSnapshot: PersistedPrSnapshotFileV1;
}): HookTriggerName[] {
  const triggers: HookTriggerName[] = [];
  const newFinishedCheckSet = hasNewFinishedCheckSet(args);

  if (
    hasNewCheckMatch({
      previousSnapshot: args.previousSnapshot,
      currentSnapshot: args.currentSnapshot,
      matches: isFailingCheck,
    })
  ) {
    triggers.push('pr:checks:fail');
  }

  if (
    hasNewCheckMatch({
      previousSnapshot: args.previousSnapshot,
      currentSnapshot: args.currentSnapshot,
      matches: isSuccessfulCheck,
    })
  ) {
    triggers.push('pr:checks:pass');
  }

  if (
    (!haveAllChecksPassed(args.previousSnapshot) || newFinishedCheckSet) &&
    haveAllChecksPassed(args.currentSnapshot)
  ) {
    triggers.push('pr:checks:pass:all');
  }

  if (newFinishedCheckSet) {
    triggers.push('pr:checks:finished');
  }

  if (
    newFinishedCheckSet &&
    haveAllChecksFinishedWithFailures(args.currentSnapshot)
  ) {
    triggers.push('pr:checks:finished:has-fail');
  }

  if (
    !hasMergeConflicts(args.previousSnapshot) &&
    hasMergeConflicts(args.currentSnapshot)
  ) {
    triggers.push('pr:merge-conflicts');
  }

  return triggers;
}

function getSnapshotCompleteness(snapshot: PersistedPrSnapshotFileV1 | null): {
  includesComments: boolean;
  includesReviews: boolean;
  includesReviewComments: boolean;
} {
  return {
    includesComments: snapshot?.includesComments ?? false,
    includesReviews: snapshot?.includesReviews ?? false,
    includesReviewComments: snapshot?.includesReviewComments ?? false,
  };
}

function isMergeabilityUnknown(
  mergeConflicts: GitHubMergeConflictSnapshot | undefined,
): boolean {
  return (
    !mergeConflicts ||
    (!mergeConflicts.hasConflicts &&
      mergeConflicts.mergeable === null &&
      (mergeConflicts.mergeableState === null ||
        mergeConflicts.mergeableState === 'unknown'))
  );
}

function normalizeSnapshotForStorage(
  previous: PersistedPrSnapshotFileV1 | null,
  current: PersistedPrSnapshotFileV1 | null,
): PersistedPrSnapshotFileV1 | null {
  if (
    !previous ||
    !current ||
    previous.pr.id !== current.pr.id ||
    previous.credentialScope !== current.credentialScope
  ) {
    return current;
  }

  const previousWasActive =
    (previous.pr.state === 'open' || previous.pr.state === 'draft') &&
    previous.pr.closedAt === null &&
    previous.pr.mergedAt === null;
  const mergeConflicts =
    previousWasActive && isMergeabilityUnknown(current.mergeConflicts)
      ? (previous.mergeConflicts ?? current.mergeConflicts)
      : current.mergeConflicts;

  return {
    ...withMergeConflicts(current, mergeConflicts),
    includesComments:
      current.includesComments || !previous.includesComments
        ? current.includesComments
        : previous.includesComments,
    includesReviews:
      current.includesReviews || !previous.includesReviews
        ? current.includesReviews
        : previous.includesReviews,
    includesReviewComments:
      current.includesReviewComments || !previous.includesReviewComments
        ? current.includesReviewComments
        : previous.includesReviewComments,
    issueComments:
      current.includesComments || !previous.includesComments
        ? current.issueComments
        : previous.issueComments,
    reviews:
      current.includesReviews || !previous.includesReviews
        ? current.reviews
        : previous.reviews,
    reviewComments:
      current.includesReviewComments || !previous.includesReviewComments
        ? current.reviewComments
        : previous.reviewComments,
  };
}

async function readTrackingFiles(
  projectId: string,
  worktreeId: string,
  repoStorageKey: string,
): Promise<{
  state: TrackingState | null;
  currentSnapshot: PersistedPrSnapshotFileV1 | null;
}> {
  const [state, currentSnapshot] = await Promise.all([
    readJsonFile(
      getStateFilePath(projectId, worktreeId, repoStorageKey),
      isTrackingStateFile,
    ),
    readSnapshotFile(
      getCurrentSnapshotFilePath(projectId, worktreeId, repoStorageKey),
    ),
  ]);

  return { state, currentSnapshot };
}

export async function readCurrentPrTrackingSnapshot(args: {
  strict?: boolean;
  projectId: string;
  worktreeId: string;
  repoStorageKey: string;
  signal?: AbortSignal;
}): Promise<{
  snapshot: PersistedPrSnapshotFileV1 | null;
  currentSnapshotPath: string;
  previousSnapshotPath: string;
}> {
  const currentSnapshotPath = getCurrentSnapshotFilePath(
    args.projectId,
    args.worktreeId,
    args.repoStorageKey,
  );
  const previousSnapshotPath = getPreviousSnapshotFilePath(
    args.projectId,
    args.worktreeId,
    args.repoStorageKey,
  );

  return {
    snapshot: await readSnapshotFile(
      currentSnapshotPath,
      args.signal,
      args.strict,
    ),
    currentSnapshotPath,
    previousSnapshotPath,
  };
}

export async function deletePrTrackingState(args: {
  projectId: string;
  worktreeId: string;
  repoStorageKey: string;
}): Promise<void> {
  await rm(
    getGitHubPrStateDir(args.projectId, args.worktreeId, args.repoStorageKey),
    {
      recursive: true,
      force: true,
    },
  );
  invalidatePreviewLookups(null);
  rememberPreviewSnapshot(args, null);
}

export async function advancePrTrackingState(args: {
  projectId: string;
  worktreeId: string;
  repoStorageKey: string;
  branchName: string;
  currentSnapshot: PersistedPrSnapshotFileV1 | null;
  credentialScope?: string;
  worktreeCreatedAt?: string;
  commit?: PrAdvanceCommit;
  committedHead?: PrAdvanceCommit['committedHead'];
  observe?: (advance: PrAdvanceObservation) => Promise<void>;
  retarget?: {
    authenticationScope: string | undefined;
    apply(snapshot: PersistedPrSnapshotFileV1): Promise<void>;
  };
  stands?: () => boolean;
}): Promise<{
  triggers: HookTriggerName[];
  currentSnapshot: PersistedPrSnapshotFileV1 | null;
  savedBefore: string | null;
  currentSnapshotPath: string;
  previousSnapshotPath: string;
}> {
  const stateDir = getGitHubPrStateDir(
    args.projectId,
    args.worktreeId,
    args.repoStorageKey,
  );
  return withPrStateWriteGuard(args.stands, () =>
    withPrStateLock(stateDir, async () => {
      assertAdvanceStands(args);
      await mkdir(stateDir, { recursive: true });
      await settleDirectPromotion(stateDir);
      const committedHead = args.committedHead ?? args.commit?.committedHead;
      if (committedHead)
        await settleStagedPrAdvance(stateDir, args, committedHead);
      assertAdvanceStands(args);
      return advanceUnlocked(args);
    }),
  );
}

function assertAdvanceStands(
  args: Pick<Parameters<typeof advancePrTrackingState>[0], 'stands'>,
): void {
  if (args.stands && !args.stands()) throw new PrPollerStaleReadError();
}

async function advanceUnlocked(
  args: Parameters<typeof advancePrTrackingState>[0],
): ReturnType<typeof advancePrTrackingState> {
  const statePath = getStateFilePath(
    args.projectId,
    args.worktreeId,
    args.repoStorageKey,
  );
  const currentPath = getCurrentSnapshotFilePath(
    args.projectId,
    args.worktreeId,
    args.repoStorageKey,
  );
  const previousPath = getPreviousSnapshotFilePath(
    args.projectId,
    args.worktreeId,
    args.repoStorageKey,
  );
  const existing = await readTrackingFiles(
    args.projectId,
    args.worktreeId,
    args.repoStorageKey,
  );
  assertAdvanceStands(args);

  const branchChanged =
    existing.state !== null && existing.state.branchName !== args.branchName;
  const storedCurrentSnapshot = existing.currentSnapshot;
  const observedCredentialScope = args.currentSnapshot
    ? args.currentSnapshot.credentialScope
    : args.credentialScope;
  const credentialScopeChanged =
    storedCurrentSnapshot !== null &&
    storedCurrentSnapshot.credentialScope !== observedCredentialScope;
  const normalizedSnapshot = normalizeSnapshotForStorage(
    storedCurrentSnapshot,
    args.currentSnapshot,
  );
  const queueSample = normalizedSnapshot
    ? interpretPrMergeQueueHookSample({
        previous:
          existing.state !== null &&
          !branchChanged &&
          !credentialScopeChanged &&
          storedCurrentSnapshot?.pr.id === normalizedSnapshot.pr.id
            ? storedCurrentSnapshot.mergeQueue
            : undefined,
        next: normalizedSnapshot.mergeQueue,
        prState: queuePrState(normalizedSnapshot.pr.state),
        observedAt: normalizedSnapshot.capturedAt,
        previousObservedAt: credentialScopeChanged
          ? normalizedSnapshot.capturedAt
          : (storedCurrentSnapshot?.capturedAt ??
            normalizedSnapshot.capturedAt),
      })
    : null;
  const nextCurrentSnapshot =
    normalizedSnapshot && queueSample
      ? withMergeQueue(normalizedSnapshot, queueSample.mergeQueue)
      : normalizedSnapshot;
  const storedSnapshotCompleteness =
    getSnapshotCompleteness(nextCurrentSnapshot);
  const state: TrackingState = {
    version: 1,
    branchName: args.branchName,
    syncedAt: new Date().toISOString(),
    currentPrId: nextCurrentSnapshot?.pr.id ?? null,
    snapshotCompleteness: storedSnapshotCompleteness,
  };
  const shouldCatchUpMergedUsage =
    storedCurrentSnapshot === null &&
    nextCurrentSnapshot !== null &&
    shouldRecordMergedPrCatchUp({
      snapshot: nextCurrentSnapshot,
      worktreeCreatedAt: args.worktreeCreatedAt,
      now: Date.now(),
    });

  if (existing.state === null || branchChanged) {
    if (shouldCatchUpMergedUsage && nextCurrentSnapshot) {
      recordWorktreePrMergedUsageEvent({
        projectId: args.projectId,
        worktreeId: args.worktreeId,
        repoStorageKey: args.repoStorageKey,
        snapshot: nextCurrentSnapshot,
      });
    }
    await writeCanonicalTrackingFiles(args, {
      statePath,
      currentPath,
      previousPath,
      state,
      previousSnapshot: null,
      currentSnapshot: nextCurrentSnapshot,
    });
    invalidatePreviewLookups(nextCurrentSnapshot);
    rememberPreviewSnapshot(args, nextCurrentSnapshot);
    return {
      triggers: [],
      currentSnapshot: nextCurrentSnapshot,
      savedBefore: null,
      currentSnapshotPath: currentPath,
      previousSnapshotPath: previousPath,
    };
  }

  const savedBefore =
    storedCurrentSnapshot?.capturedAt ?? existing.state.syncedAt;
  const triggers: HookTriggerName[] = [];
  if (!storedCurrentSnapshot && nextCurrentSnapshot) {
    if (shouldCatchUpMergedUsage) {
      recordWorktreePrMergedUsageEvent({
        projectId: args.projectId,
        worktreeId: args.worktreeId,
        repoStorageKey: args.repoStorageKey,
        snapshot: nextCurrentSnapshot,
      });
    }
    if (
      nextCurrentSnapshot.pr.state === 'open' ||
      nextCurrentSnapshot.pr.state === 'draft'
    ) {
      triggers.push('pr:create');
    }
    triggers.push(
      ...collectCheckAndConflictTriggers({
        previousSnapshot: null,
        currentSnapshot: nextCurrentSnapshot,
      }),
    );
  } else if (storedCurrentSnapshot && nextCurrentSnapshot) {
    if (storedCurrentSnapshot.pr.id !== nextCurrentSnapshot.pr.id) {
      if (
        nextCurrentSnapshot.pr.state === 'open' ||
        nextCurrentSnapshot.pr.state === 'draft'
      ) {
        triggers.push('pr:create');
      }
      triggers.push(
        ...collectCheckAndConflictTriggers({
          previousSnapshot: null,
          currentSnapshot: nextCurrentSnapshot,
        }),
      );
    } else {
      if (!areRelevantLabelsEqual(storedCurrentSnapshot, nextCurrentSnapshot)) {
        triggers.push('pr:update:labels');
      }
      const resetCommentBaseline =
        credentialScopeChanged ||
        hasCommentBaselineReset({
          previousCompleteness: existing.state.snapshotCompleteness,
          currentSnapshot: nextCurrentSnapshot,
        });
      if (
        !resetCommentBaseline &&
        hasCommentDiff(storedCurrentSnapshot, nextCurrentSnapshot)
      ) {
        triggers.push('pr:update:comments');
      }
      const newSubmittedReviewIds = credentialScopeChanged
        ? []
        : getNewSubmittedReviewIds(storedCurrentSnapshot, nextCurrentSnapshot);
      if (newSubmittedReviewIds.length > 0) {
        triggers.push('pr:reviews:new');
      }
      if (
        hasNewReviewWithInlineComments({
          reviewIds: newSubmittedReviewIds,
          currentSnapshot: nextCurrentSnapshot,
        })
      ) {
        triggers.push('pr:reviews:new:has-comments');
      }
      triggers.push(
        ...collectCheckAndConflictTriggers({
          previousSnapshot: storedCurrentSnapshot,
          currentSnapshot: nextCurrentSnapshot,
        }),
        ...(queueSample?.triggers ?? []),
      );

      const previousState = storedCurrentSnapshot.pr.state;
      const currentState = nextCurrentSnapshot.pr.state;
      if (previousState !== 'merged' && currentState === 'merged') {
        triggers.push('pr:merged');
        recordWorktreePrMergedUsageEvent({
          projectId: args.projectId,
          worktreeId: args.worktreeId,
          repoStorageKey: args.repoStorageKey,
          snapshot: nextCurrentSnapshot,
        });
      } else if (
        previousState !== 'closed' &&
        previousState !== 'merged' &&
        currentState === 'closed'
      ) {
        triggers.push('pr:closed');
      }
    }
  }

  if (args.observe && nextCurrentSnapshot) {
    try {
      await args.observe({
        triggers,
        previousSnapshot:
          storedCurrentSnapshot?.pr.id === nextCurrentSnapshot.pr.id
            ? storedCurrentSnapshot
            : null,
        previousCapturedAt: storedCurrentSnapshot?.capturedAt ?? null,
        currentSnapshot: nextCurrentSnapshot,
      });
    } catch (error) {
      logMainProcessWarn(
        '[github-pr-hook-state] a PR advance observer failed',
        error,
      );
    }
  }

  assertAdvanceStands(args);
  let retargetDue = false;
  const pendingRetarget = existing.state.pendingRetarget;
  if (typeof pendingRetarget === 'string')
    state.pendingRetarget = pendingRetarget;
  if (args.retarget && nextCurrentSnapshot?.pr.state === 'merged') {
    const key = createHash('sha256')
      .update(
        JSON.stringify([
          args.worktreeCreatedAt,
          args.branchName,
          args.retarget.authenticationScope,
          observedCredentialScope,
          nextCurrentSnapshot.repository.fullName,
          nextCurrentSnapshot.pr.id,
          nextCurrentSnapshot.branch.baseRefName,
        ]),
      )
      .digest('hex');
    if (triggers.includes('pr:merged') || pendingRetarget === key) {
      state.pendingRetarget = key;
      retargetDue = true;
    }
  }
  const files = {
    statePath,
    currentPath,
    previousPath,
    state,
    previousSnapshot: credentialScopeChanged ? null : storedCurrentSnapshot,
    currentSnapshot: nextCurrentSnapshot,
  };
  if (args.commit && triggers.length > 0) {
    const stateDir = getGitHubPrStateDir(
      args.projectId,
      args.worktreeId,
      args.repoStorageKey,
    );
    const head = randomUUID();
    await writeTrackingFiles({
      ...files,
      statePath: stagedPath(statePath),
      currentPath: stagedPath(currentPath),
      previousPath: stagedPath(previousPath),
    });
    const marker: StagedPrAdvance = {
      version: 1,
      head,
      current: nextCurrentSnapshot !== null,
      previous: files.previousSnapshot !== null,
    };
    if (args.stands && !args.stands()) {
      await discardStagedPrAdvance(stateDir).catch(() => undefined);
      throw new PrPollerStaleReadError();
    }
    await writeFile(
      join(stateDir, STAGED_ADVANCE_FILE),
      JSON.stringify(marker),
      'utf8',
    );
    try {
      await args.commit.accept({
        subject: prAdvanceSubject(args),
        head,
        triggers,
        currentSnapshot: nextCurrentSnapshot,
        savedBefore,
      });
    } catch (error) {
      const committed = await args.commit
        .committedHead(prAdvanceSubject(args))
        .then(
          (value): { head: string | null } => ({ head: value }),
          () => null,
        );
      if (committed?.head === head)
        await withoutPrStateWriteGuard(() =>
          promoteStagedPrAdvance(stateDir, marker),
        );
      else if (committed) await discardStagedPrAdvance(stateDir);
      throw error;
    }
    try {
      await withoutPrStateWriteGuard(() =>
        promoteStagedPrAdvance(stateDir, marker),
      );
    } catch (error) {
      logMainProcessWarn(
        '[github-pr-hook-state] could not promote a committed PR advance',
        error,
      );
      const staged = async (canonical: string): Promise<string> =>
        (await pathExists(stagedPath(canonical)))
          ? stagedPath(canonical)
          : canonical;
      return {
        triggers,
        currentSnapshot: nextCurrentSnapshot,
        savedBefore,
        currentSnapshotPath: await staged(currentPath),
        previousSnapshotPath: marker.previous
          ? await staged(previousPath)
          : stagedPath(previousPath),
      };
    }
  } else {
    await writeCanonicalTrackingFiles(args, files);
  }
  invalidatePreviewLookups(nextCurrentSnapshot);
  rememberPreviewSnapshot(args, nextCurrentSnapshot);

  if (retargetDue && args.retarget && nextCurrentSnapshot && args.stands?.()) {
    try {
      await args.retarget.apply(nextCurrentSnapshot);
      if (args.stands()) {
        delete state.pendingRetarget;
        const aside = directStagedPath(statePath);
        await writeFile(aside, JSON.stringify(state, null, 2), 'utf8');
        await rename(aside, statePath);
      }
    } catch (error) {
      if (args.stands())
        logMainProcessWarn(
          '[github-pr-hook-state] dependent retarget pending',
          error,
        );
    }
  }

  return {
    triggers,
    currentSnapshot: nextCurrentSnapshot,
    savedBefore,
    currentSnapshotPath: currentPath,
    previousSnapshotPath: previousPath,
  };
}

export const PR_ADVANCE_SOURCE = 'github.pr';
const STAGED_ADVANCE_FILE = 'advance.next.json';

export interface PrAdvanceCommit {
  committedHead: (subject: string) => Promise<string | null>;
  accept: (advance: {
    subject: string;
    head: string;
    triggers: HookTriggerName[];
    currentSnapshot: PersistedPrSnapshotFileV1 | null;
    savedBefore: string;
  }) => Promise<void>;
}

export interface PrAdvanceObservation {
  triggers: readonly HookTriggerName[];
  previousSnapshot: PersistedPrSnapshotFileV1 | null;
  previousCapturedAt: string | null;
  currentSnapshot: PersistedPrSnapshotFileV1;
}

interface StagedPrAdvance {
  version: 1;
  head: string;
  current: boolean;
  previous: boolean;
}

export function prAdvanceSubject(args: {
  projectId: string;
  worktreeId: string;
  repoStorageKey: string;
}): string {
  return `${args.projectId}\0${args.worktreeId}\0${args.repoStorageKey}`;
}

const prStateLocks = new Map<string, Promise<unknown>>();

async function withPrStateLock<T>(
  stateDir: string,
  run: () => Promise<T>,
): Promise<T> {
  const prior = prStateLocks.get(stateDir) ?? Promise.resolve();
  const next = prior.catch(() => undefined).then(run);
  const settled = next.catch(() => undefined);
  prStateLocks.set(stateDir, settled);
  try {
    return await next;
  } finally {
    if (prStateLocks.get(stateDir) === settled) prStateLocks.delete(stateDir);
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

function stagedPath(filePath: string): string {
  return filePath.replace(/\.json$/, '.next.json');
}

function isStagedPrAdvance(value: unknown): value is StagedPrAdvance {
  return (
    isRecord(value) &&
    value.version === 1 &&
    typeof value.head === 'string' &&
    typeof value.current === 'boolean' &&
    typeof value.previous === 'boolean'
  );
}

async function promoteStagedFile(
  staged: string,
  target: string,
  present: boolean,
): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    const beforeSeq = currentRenameRetryExhaustedSeq();
    try {
      await rename(staged, target);
      return;
    } catch (error) {
      if (isMissingPreviewFile(error)) {
        if (!present) await rm(target, { force: true });
        return;
      }
      if (
        !(await waitForWindowsRenameRetry(
          error,
          attempt,
          { platform: renamePlatform, sleep: renameSleep },
          beforeSeq,
        ))
      ) {
        throw error;
      }
    }
  }
}

async function promoteStagedPrAdvance(
  stateDir: string,
  marker: StagedPrAdvance,
): Promise<void> {
  await promoteStagedFile(
    join(stateDir, 'state.next.json'),
    join(stateDir, 'state.json'),
    true,
  );
  await promoteStagedFile(
    join(stateDir, 'previous.next.json'),
    join(stateDir, 'previous.json'),
    marker.previous,
  );
  await promoteStagedFile(
    join(stateDir, 'current.next.json'),
    join(stateDir, 'current.json'),
    marker.current,
  );
  await rm(join(stateDir, STAGED_ADVANCE_FILE), { force: true });
}

async function discardStagedPrAdvance(stateDir: string): Promise<void> {
  await Promise.all(
    ['state.next.json', 'current.next.json', 'previous.next.json'].map((name) =>
      rm(join(stateDir, name), { force: true }),
    ),
  );
  await rm(join(stateDir, STAGED_ADVANCE_FILE), { force: true });
}

async function settleStagedPrAdvance(
  stateDir: string,
  location: { projectId: string; worktreeId: string; repoStorageKey: string },
  committedHead: (subject: string) => Promise<string | null>,
): Promise<void> {
  let raw: string | null;
  try {
    raw = await readFile(join(stateDir, STAGED_ADVANCE_FILE), 'utf8');
  } catch (error) {
    if (!isMissingPreviewFile(error)) throw error;
    raw = null;
  }
  let marker: StagedPrAdvance | null = null;
  if (raw !== null) {
    try {
      const parsed: unknown = JSON.parse(raw);
      marker = isStagedPrAdvance(parsed) ? parsed : null;
    } catch {
      marker = null;
    }
  }
  if (!marker) {
    await discardStagedPrAdvance(stateDir);
    return;
  }
  if ((await committedHead(prAdvanceSubject(location))) === marker.head)
    await withoutPrStateWriteGuard(() =>
      promoteStagedPrAdvance(stateDir, marker),
    );
  else await discardStagedPrAdvance(stateDir);
}

export async function settlePrTrackingState(
  args: { projectId: string; worktreeId: string; repoStorageKey: string },
  committedHead: (subject: string) => Promise<string | null>,
): Promise<void> {
  const stateDir = getGitHubPrStateDir(
    args.projectId,
    args.worktreeId,
    args.repoStorageKey,
  );
  await withPrStateLock(stateDir, async () => {
    await settleDirectPromotion(stateDir);
    await settleStagedPrAdvance(stateDir, args, committedHead);
  });
}

function queuePrState(
  state: PersistedPrSnapshotFileV1['pr']['state'],
): 'open' | 'merged' | 'closed' {
  return state === 'draft' ? 'open' : state;
}

function shouldRecordMergedPrCatchUp(args: {
  snapshot: PersistedPrSnapshotFileV1;
  worktreeCreatedAt?: string;
  now: number;
}): boolean {
  if (args.snapshot.pr.state !== 'merged') {
    return false;
  }
  const createdAt = Date.parse(args.worktreeCreatedAt ?? '');
  const mergedAt = Date.parse(args.snapshot.pr.mergedAt ?? '');
  if (!Number.isFinite(createdAt) || !Number.isFinite(mergedAt)) {
    return false;
  }
  const age = args.now - mergedAt;
  return (
    mergedAt >= createdAt && age >= 0 && age <= MERGED_PR_CATCH_UP_WINDOW_MS
  );
}

function recordWorktreePrMergedUsageEvent(args: {
  projectId: string;
  worktreeId: string;
  repoStorageKey: string;
  snapshot: PersistedPrSnapshotFileV1;
}): void {
  const timestamp = new Date().toISOString();
  const repoScope = getUsageRepoScopeFromStorageKey(args);
  getExecutionObservabilityIngest().recordUsageMetricEvent({
    version: 1,
    id: `worktree-pr-merged:${args.projectId}/${args.worktreeId}:${repoScope.repoId}:${String(args.snapshot.pr.number)}`,
    type: 'worktree_pr_merged',
    timestamp,
    workspaceId: args.projectId,
    worktreeId: args.worktreeId,
    repoId: repoScope.repoId,
    repoLabel: repoScope.repoLabel,
    prNumber: args.snapshot.pr.number,
    prUrl: args.snapshot.pr.htmlUrl,
    mergedAt: args.snapshot.pr.mergedAt ?? timestamp,
    repos: [repoScope],
  });
}

async function writeTrackingFiles(args: {
  statePath: string;
  currentPath: string;
  previousPath: string;
  state: TrackingState;
  previousSnapshot: PersistedPrSnapshotFileV1 | null;
  currentSnapshot: PersistedPrSnapshotFileV1 | null;
}): Promise<void> {
  const settled = await Promise.allSettled([
    writeFile(args.statePath, JSON.stringify(args.state, null, 2), 'utf8'),
    writeSnapshotFile(args.currentPath, args.currentSnapshot),
    writeSnapshotFile(args.previousPath, args.previousSnapshot),
  ]);
  const failed = settled.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
}

function directStagedPath(filePath: string): string {
  return filePath.replace(/\.json$/, '.direct.json');
}

const DIRECT_PROMOTION_FILE = 'direct.next.json';

interface DirectPromotion {
  version: 1;
  digests: (string | null)[];
  current: boolean;
  previous: boolean;
}

function isDirectPromotion(value: unknown): value is DirectPromotion {
  return (
    isRecord(value) &&
    value.version === 1 &&
    typeof value.current === 'boolean' &&
    typeof value.previous === 'boolean' &&
    Array.isArray(value.digests) &&
    value.digests.length === 3 &&
    value.digests.every((item) => item === null || typeof item === 'string')
  );
}

type DirectPromotionMove = { from: string; to: string; present: boolean };

function directPromotionMoves(
  stateDir: string,
  present: { current: boolean; previous: boolean },
): DirectPromotionMove[] {
  const move = (name: string, isPresent: boolean): DirectPromotionMove => ({
    from: directStagedPath(join(stateDir, name)),
    to: join(stateDir, name),
    present: isPresent,
  });
  return [
    move('state.json', true),
    move('previous.json', present.previous),
    move('current.json', present.current),
  ];
}

async function settleDirectPromotion(stateDir: string): Promise<void> {
  const markerPath = join(stateDir, DIRECT_PROMOTION_FILE);
  let raw: string;
  try {
    raw = await readFile(markerPath, 'utf8');
  } catch (error) {
    if (isMissingPreviewFile(error)) return;
    throw error;
  }
  let marker: DirectPromotion | null = null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isDirectPromotion(parsed))
      throw new Error('Invalid PR state promotion marker.');
    marker = parsed;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const stagedExists = async (name: string): Promise<boolean> => {
    try {
      await stat(directStagedPath(join(stateDir, name)));
      return true;
    } catch (error) {
      if (isMissingPreviewFile(error)) return false;
      throw error;
    }
  };
  const present = marker ?? {
    current: await stagedExists('current.json'),
    previous: await stagedExists('previous.json'),
  };
  await withoutPrStateWriteGuard(() =>
    promote({
      marker: marker
        ? { path: markerPath, data: null, digests: marker.digests }
        : { path: markerPath, data: { version: 1, ...present } },
      moves: directPromotionMoves(stateDir, present),
    }),
  );
}

async function writeCanonicalTrackingFiles(
  args: Pick<Parameters<typeof advancePrTrackingState>[0], 'stands'>,
  files: Parameters<typeof writeTrackingFiles>[0],
): Promise<void> {
  assertAdvanceStands(args);
  if (!args.stands) {
    await withoutPrStateWriteGuard(() => writeTrackingFiles(files));
    return;
  }
  const stateDir = dirname(files.statePath);
  const markerPath = join(stateDir, DIRECT_PROMOTION_FILE);
  const aside = {
    statePath: directStagedPath(files.statePath),
    currentPath: directStagedPath(files.currentPath),
    previousPath: directStagedPath(files.previousPath),
  };
  const present = {
    current: files.currentSnapshot !== null,
    previous: files.previousSnapshot !== null,
  };
  try {
    await writeTrackingFiles({ ...files, ...aside });
    assertAdvanceStands(args);
    await promote({
      marker: {
        path: markerPath,
        data: { version: 1, ...present },
      },
      moves: directPromotionMoves(stateDir, present),
    });
  } catch (error) {
    if (!(await pathExists(markerPath)))
      await withoutPrStateWriteGuard(() =>
        Promise.all(
          Object.values(aside).map((path) => rm(path, { force: true })),
        ),
      ).catch(() => undefined);
    throw error;
  }
}

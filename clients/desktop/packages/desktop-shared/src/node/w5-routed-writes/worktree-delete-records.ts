import {
  unavailableWorktreeRecovery,
  worktreeRecoveryStoppingPoint,
  type WorktreeRecoveryDescription,
} from '@canopy/protocol/remote-control/shell/worktree-recovery';
import type { DestructiveRecoveryRecord } from '../w5-destructive-journal';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from 'node:path';
import { LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN } from '@canopy/protocol/remote-control/shell/lifecycle-journal';
import type { W5CommitLogFileStore } from '@canopy/core-runtime/node/w5/commit-log-file-store';
import { W5CommitRefusedError } from '@canopy/core-runtime/node/w5/commit-log/errors';
import { currentW5CommitScope } from '@canopy/core-runtime/node/w5/commit-scope';
import {
  worktreeCheckoutNameOfRow,
  worktreeStorageKeyOfRow,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { isJsonObject } from '@canopy/core-runtime/node/w5/file-store';
import { worktreeCheckoutRootOfManifest } from '@canopy/core-runtime/node/workspace/worktree-checkout-location';
import {
  readWorkspaceIndex,
  readWorkspaceManifest,
  readWorktreeList,
} from '@canopy/core-runtime/node/workspace/read-formats';
import {
  includedMemberCheckouts,
  memberCheckoutSweep,
  readRecordedCheckouts,
  recordedMemberCheckoutDirName,
  type MemberCheckoutRepo,
} from '@canopy/core-runtime/node/workspace/member-checkouts';
import { getCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import { validateId } from '@canopy/execution-engine/node/lib/validation';
import { isPathInside } from '@canopy/execution-engine/node/lib/path-safety';
import { journalSchema } from '../w5-destructive-journal';

export function deleteRefusal(message: string): W5CommitRefusedError {
  return new W5CommitRefusedError('recovery-required', message);
}

export function deletionRecordPaths(workspaceId: string): {
  index: string;
  manifest: string;
  list: string;
} {
  validateId(workspaceId, 'workspaceId');
  const root = join(getCanopyDataDir(), 'workspaces');
  return {
    index: join(root, 'index.json'),
    manifest: join(root, workspaceId, 'workspace.json'),
    list: join(root, workspaceId, 'worktrees.json'),
  };
}

interface DeleteCheckout {
  repositoryPath: string;
  checkoutPath: string;
}

export interface WorktreeDeletePlan {
  workspaceId: string;
  worktreeId: string;
  /** The target row's storage key, read while the row exists. */
  storageKey: string;
  createdAt: string;
  description: string;
  checkouts: DeleteCheckout[];
  root: string;
  multiRepo: boolean;
}

/**
 * The expected checkouts that `recorded` names, or `undefined` when it names
 * any other or repeats one. An `exact` scope, and the root checkout always,
 * must be named in full.
 */
function selectRecordedCheckouts(
  expected: readonly DeleteCheckout[],
  recorded: readonly DeleteCheckout[],
  root: string,
  exact: boolean,
): DeleteCheckout[] | undefined {
  const key = (entry: DeleteCheckout): string =>
    JSON.stringify([entry.repositoryPath, entry.checkoutPath]);
  const expectedKeys = new Set(expected.map(key));
  const selected = new Set<string>();
  for (const entry of recorded) {
    const entryKey = key(entry);
    if (!expectedKeys.has(entryKey) || selected.has(entryKey)) return undefined;
    selected.add(entryKey);
  }
  if (
    expected.some(
      (entry) =>
        (exact || entry.checkoutPath === root) && !selected.has(key(entry)),
    )
  )
    return undefined;
  return expected.filter((entry) => selected.has(key(entry)));
}

function timestamp(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    Number.isFinite(Date.parse(value))
  );
}

function validateLifecycle(row: Record<string, unknown>): void {
  if (row.setupPhase !== undefined && row.setupPhase !== 'git-ready')
    throw deleteRefusal('Worktree creation is incomplete or unreadable.');
  for (const field of [
    'splitRecoveryRequired',
    'pendingArchiveBranchDeletion',
    'pendingArchiveBranchDeletions',
  ])
    if (row[field] !== undefined)
      throw deleteRefusal('This worktree has unresolved lifecycle evidence.');
  const creation = row.creation;
  if (creation === undefined) return;
  if (
    !isJsonObject(creation) ||
    typeof creation.operationId !== 'string' ||
    !creation.operationId ||
    creation.state !== 'complete' ||
    creation.phase !== 'git-ready' ||
    !Array.isArray(creation.checkouts) ||
    creation.checkouts.some(
      (entry: unknown) =>
        !isJsonObject(entry) ||
        typeof entry.repositoryPath !== 'string' ||
        typeof entry.checkoutPath !== 'string',
    )
  )
    throw deleteRefusal('Worktree creation needs recovery.');
}

/** Uses entry images when a decision has fenced these files, not a second observation. */
async function readRecord(
  store: W5CommitLogFileStore,
  path: string,
): Promise<{ state: 'present'; raw: string }> {
  const observed = currentW5CommitScope()?.observed.get(path);
  const read = observed
    ? observed.previousRaw === null
      ? { state: 'absent' as const }
      : { state: 'present' as const, raw: observed.previousRaw }
    : await store.read(path);
  if (read.state !== 'present')
    throw deleteRefusal('Project records are missing or unreadable.');
  return read;
}

/** No convenience projections: unknown list/row fields survive final removal. */
export async function readWorktreeDeletePlan(
  store: W5CommitLogFileStore,
  workspaceId: string,
  worktreeId: string,
): Promise<WorktreeDeletePlan> {
  validateId(workspaceId, 'workspaceId');
  validateId(worktreeId, 'worktreeId');
  const paths = deletionRecordPaths(workspaceId);
  const index = readWorkspaceIndex(
    await readRecord(store, paths.index),
    () => undefined,
  );
  if (
    index.authority !== 'ok' ||
    new Set(index.entries.map((row) => row.id)).size !== index.entries.length
  )
    throw deleteRefusal('The project list is incomplete or ambiguous.');
  for (const entry of index.entries) validateId(entry.id, 'workspaceId');
  const workspace = index.entries.find((row) => row.id === workspaceId);
  if (!workspace || workspace.type === 'cowork')
    throw deleteRefusal('The project was not found or has no worktrees.');
  const manifest = readWorkspaceManifest(
    await readRecord(store, paths.manifest),
  );
  const listRead = await readRecord(store, paths.list);
  const list = readWorktreeList(listRead, workspaceId);
  if (
    manifest.authority !== 'ok' ||
    manifest.document.type !== workspace.type ||
    list.authority !== 'ok' ||
    !list.complete ||
    new Set(list.worktrees.map((row) => row.uuid)).size !==
      list.worktrees.length
  )
    throw deleteRefusal(
      'Project settings or worktree records are incomplete or ambiguous.',
    );
  for (const row of list.worktrees) {
    validateId(row.uuid, 'worktreeId');
    if (!timestamp(row.createdAt) || !row.branchName)
      throw deleteRefusal('A worktree incarnation is unreadable.');
    validateLifecycle(row);
  }
  const target = list.worktrees.find((row) => row.uuid === worktreeId);
  if (!target) throw deleteRefusal('The worktree was not found.');
  const config = manifest.document;
  const workspaceRecord = index.rawEntriesById.get(workspaceId);
  for (const field of ['creation', 'recovery', 'splitRecoveryRequired'])
    if (config[field] !== undefined || workspaceRecord?.[field] !== undefined)
      throw deleteRefusal('The project has unresolved lifecycle evidence.');
  const root = join(
    getCanopyDataDir(),
    'workspaces',
    workspaceId,
    worktreeCheckoutRootOfManifest(config),
    worktreeCheckoutNameOfRow(target),
  );
  const targets: Array<{ repositoryPath: string; member: boolean }> = [];
  const add = (repositoryPath: unknown, member: boolean): string => {
    if (
      typeof repositoryPath !== 'string' ||
      !isAbsolute(repositoryPath) ||
      repositoryPath.includes('\0') ||
      isPathInside(root, repositoryPath) ||
      targets.some(
        (entry) =>
          resolve(entry.repositoryPath) === resolve(repositoryPath) &&
          // Members may share a repository (and its one checkout); nothing else may.
          !(entry.member && member),
      )
    )
      throw deleteRefusal('The repository targets are unsafe or ambiguous.');
    targets.push({ repositoryPath, member });
    return repositoryPath;
  };
  // Layouts that a row's recorded checkouts may match as a whole. They differ
  // only when members share a repository: one checkout per repository
  // (grouped), or one per member (legacy, written before grouping).
  let layouts: DeleteCheckout[][];
  let sweep: DeleteCheckout[];
  // Tried last: a reorder moves a group's owner, not its checkout.
  let reordered: DeleteCheckout[] | undefined;
  const formerOwnerPeers = new Map<string, string[]>();
  if (workspace.type === 'single-repo') {
    sweep = [
      { repositoryPath: add(config.repoPath, false), checkoutPath: root },
    ];
    layouts = [sweep];
  } else {
    if (!Array.isArray(config.repos))
      throw deleteRefusal('The repository list is unreadable.');
    const members: MemberCheckoutRepo[] = [];
    for (const repo of config.repos) {
      if (
        !isJsonObject(repo) ||
        typeof repo.id !== 'string' ||
        members.some((member) => member.id === repo.id)
      )
        throw deleteRefusal('The repository list is ambiguous.');
      validateId(repo.id, 'repoId');
      members.push({ id: repo.id, repoPath: add(repo.repoPath, true) });
    }
    const source: DeleteCheckout[] =
      config.sourceRepoPath === undefined
        ? []
        : [
            {
              repositoryPath: add(config.sourceRepoPath, false),
              checkoutPath: root,
            },
          ];
    const includedRepoIds = target.includedRepoIds;
    if (
      includedRepoIds !== undefined &&
      (!Array.isArray(includedRepoIds) ||
        new Set(includedRepoIds).size !== includedRepoIds.length ||
        includedRepoIds.some(
          (id: unknown) =>
            typeof id !== 'string' ||
            !members.some((member) => member.id === id),
        ))
    )
      throw deleteRefusal('The worktree repository scope is unreadable.');
    const included = new Set(
      Array.isArray(includedRepoIds)
        ? includedRepoIds.filter(
            (id: unknown): id is string => typeof id === 'string',
          )
        : members.map((member) => member.id),
    );
    const checkout = (repositoryPath: string, id: string): DeleteCheckout => ({
      repositoryPath,
      checkoutPath: join(root, 'repos', id),
    });
    const groups = includedMemberCheckouts(members, included);
    const grouped = groups.map((group) =>
      checkout(group.repoPath, group.dirName),
    );
    const legacy = members
      .filter((member) => included.has(member.id))
      .map((member) => checkout(member.repoPath, member.id));
    layouts = groups.some((group) => group.memberIds.length > 1)
      ? [
          [...grouped, ...source],
          [...legacy, ...source],
        ]
      : [[...legacy, ...source]];
    const recorded = readRecordedCheckouts(target.creation);
    const regrouped = groups.map((group) => {
      const dirName = recordedMemberCheckoutDirName(
        members,
        group.dirName,
        recorded,
      );
      const formerOwner =
        dirName === group.dirName || !group.memberIds.includes(dirName)
          ? undefined
          : members.find((member) => member.id === dirName);
      if (!formerOwner) return checkout(group.repoPath, group.dirName);
      // Create recorded the then-owner's own spelling of the repository path.
      const entry = checkout(formerOwner.repoPath, dirName);
      formerOwnerPeers.set(
        entry.checkoutPath,
        group.memberIds
          .filter((id) => id !== dirName)
          .map((id) => join(root, 'repos', id)),
      );
      return entry;
    });
    if (formerOwnerPeers.size > 0) reordered = [...regrouped, ...source];
    sweep = [
      ...memberCheckoutSweep(members, included).map((member) =>
        checkout(member.repoPath, member.id),
      ),
      ...source,
    ];
  }
  let checkouts = sweep;
  if (isJsonObject(target.creation)) {
    const recorded = target.creation.checkouts;
    if (!Array.isArray(recorded))
      throw deleteRefusal(
        'The recorded checkout targets disagree with project settings.',
      );
    const recordedCheckouts = recorded.map((entry: unknown): DeleteCheckout => {
      if (
        !isJsonObject(entry) ||
        typeof entry.repositoryPath !== 'string' ||
        typeof entry.checkoutPath !== 'string'
      )
        throw deleteRefusal('Worktree creation needs recovery.');
      return {
        repositoryPath: entry.repositoryPath,
        checkoutPath: entry.checkoutPath,
      };
    });
    // Only source-backed creation can filter repos through mutable canopy.json.
    // Pin that subset to creation; other scopes must remain exact.
    const exact =
      workspace.type === 'single-repo' ||
      config.sourceRepoPath === undefined ||
      target.includedRepoIds !== undefined;
    const select = (layout: DeleteCheckout[]): DeleteCheckout[] | undefined =>
      selectRecordedCheckouts(layout, recordedCheckouts, root, exact);
    let selected = layouts
      .map(select)
      .find((selection) => selection !== undefined);
    if (!selected && reordered) {
      selected = select(reordered);
      // Settings and record can't tell a reorder from a record naming the
      // wrong member; the folders can. Once deleted, neither folder is present.
      for (const { checkoutPath } of selected ?? []) {
        const peers = formerOwnerPeers.get(checkoutPath);
        if (!peers || (await presentUnaliased(checkoutPath))) continue;
        for (const peer of peers)
          if (await presentUnaliased(peer))
            throw deleteRefusal(
              'The recorded checkout targets disagree with the worktree folders.',
            );
      }
    }
    if (!selected)
      throw deleteRefusal(
        'The recorded checkout targets disagree with project settings.',
      );
    checkouts = selected;
  }
  return {
    workspaceId,
    worktreeId,
    storageKey: worktreeStorageKeyOfRow(target),
    createdAt: target.createdAt,
    root,
    checkouts,
    multiRepo: workspace.type === 'multi-repo',
    description: JSON.stringify([
      workspace.type,
      config.createdAt,
      target.createdAt,
      target.branchName,
      checkouts,
    ]),
  };
}

export async function assertNoConflictingW5Reservation(
  store: W5CommitLogFileStore,
  workspaceId: string,
  ownId?: string,
  onlyOperation?: string,
): Promise<void> {
  for (const reservation of await store.readReservations()) {
    if (reservation.reservationId === ownId) continue;
    if (onlyOperation !== undefined && reservation.operation !== onlyOperation)
      continue;
    const diagnostics = reservation.diagnostics;
    if (
      !isJsonObject(diagnostics) ||
      typeof diagnostics.workspaceId !== 'string' ||
      diagnostics.workspaceId === workspaceId
    )
      throw deleteRefusal(
        'Another operation in this project needs completion or manual recovery. Keep its files and idempotency key.',
      );
  }
}

function absent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    Reflect.get(error, 'code') === 'ENOENT'
  );
}

/** Root aliases are canonicalized at admission; owned components below it must not be links. */
export async function assertDeleteTargetUnaliased(path: string): Promise<void> {
  const root = resolve(getCanopyDataDir());
  const target = resolve(path);
  if (target !== root && !isPathInside(root, target))
    throw deleteRefusal('A deletion target is outside its admitted data root.');
  const canonicalRoot = await realpath(root);
  let current = target;
  while (current !== root) {
    const stat = await lstat(current).catch((error: unknown) => {
      if (!absent(error)) throw error;
      return undefined;
    });
    if (
      stat &&
      (stat.isSymbolicLink() ||
        resolve(await realpath(current)) !==
          join(canonicalRoot, relative(root, current)))
    )
      throw deleteRefusal('A deletion target is linked or ambiguous.');
    current = dirname(current);
  }
  if ((await realpath(root)) !== canonicalRoot)
    throw deleteRefusal('The admitted deletion root changed.');
}

async function presentUnaliased(path: string): Promise<boolean> {
  await assertDeleteTargetUnaliased(path);
  return lstat(path).then(
    () => true,
    (error: unknown) => {
      if (!absent(error)) throw error;
      return false;
    },
  );
}

function lifecycleRefusal(
  plan: WorktreeDeletePlan,
  check: string,
  record?: DestructiveRecoveryRecord,
): W5CommitRefusedError {
  const recovery: WorktreeRecoveryDescription = unavailableWorktreeRecovery(
    {
      workspaceId: plan.workspaceId,
      worktreeId: plan.worktreeId,
      createdAt: plan.createdAt,
    },
    { intent: 'delete', expectedCreatedAt: plan.createdAt },
    check,
  );
  if (
    check === 'unreadable-entry' ||
    check === 'journal-directory-unreadable'
  ) {
    recovery.code = 'external.worktree_recovery_unreadable';
    recovery.destination = {
      kind: 'journal-review',
      reason:
        check === 'unreadable-entry'
          ? 'unreadable-entry'
          : 'directory-unreadable',
    };
  }
  if (check === 'legacy-journal-unreadable')
    recovery.code = 'external.worktree_recovery_unreadable';
  if (record) {
    recovery.evidence = {
      kind: 'journal',
      operation: record.operation,
      operationId: record.operationId,
      attribution:
        record.workspaceId === plan.workspaceId &&
        (record.worktreeId === plan.worktreeId ||
          record.worktreeId === plan.storageKey) &&
        record.createdAt === plan.createdAt
          ? 'subject'
          : 'other',
    };
    recovery.stoppingPoint = worktreeRecoveryStoppingPoint(record.steps);
  }
  return new W5CommitRefusedError(
    'recovery-required',
    'An interrupted lifecycle needs manual recovery.',
    { recovery },
  );
}

/** Read only. Even an unreadable foreign journal refuses before workspace filtering. */
export async function assertDeleteLifecycleClear(
  plan: WorktreeDeletePlan,
): Promise<void> {
  const directory = join(getCanopyDataDir(), 'w5', 'destructive-lifecycles');
  let names: string[];
  try {
    await assertDeleteTargetUnaliased(directory);
    names = await readdir(directory).catch((error: unknown) => {
      if (!absent(error)) throw error;
      return [];
    });
  } catch {
    throw lifecycleRefusal(plan, 'journal-directory-unreadable');
  }
  for (const name of names) {
    if (!LIFECYCLE_JOURNAL_ENTRY_NAME_PATTERN.test(name)) continue;
    const path = join(directory, name);
    let record: DestructiveRecoveryRecord;
    try {
      await assertDeleteTargetUnaliased(path);
      record = journalSchema.parse(JSON.parse(await readFile(path, 'utf8')));
    } catch {
      throw lifecycleRefusal(plan, 'unreadable-entry');
    }
    if (
      record.workspaceId === plan.workspaceId &&
      (record.worktreeId === undefined ||
        record.worktreeId === plan.worktreeId ||
        // A journal written before the UUID switch names a legacy row by its old ID.
        record.worktreeId === plan.storageKey) &&
      (record.state !== 'completed' || record.cleanupRequired)
    )
      throw lifecycleRefusal(plan, 'stranded-journal-scan', record);
  }
  const archive = join(
    getCanopyDataDir(),
    'workspaces',
    plan.workspaceId,
    'archived-containers',
    plan.worktreeId,
  );
  for (const path of [
    join(archive, 'recovery.staged.json'),
    join(archive, 'git-state.staged.json'),
    join(dirname(plan.root), `.${basename(plan.root)}.archive-quarantine`),
    join(
      getCanopyDataDir(),
      'workspaces',
      plan.workspaceId,
      'worktree-data',
      plan.storageKey,
      'archive-recovery-evidence',
    ),
  ]) {
    let present: boolean;
    try {
      await assertDeleteTargetUnaliased(path);
      present = await lstat(path)
        .then(() => true)
        .catch((error: unknown) => {
          if (!absent(error)) throw error;
          return false;
        });
    } catch {
      throw lifecycleRefusal(plan, 'legacy-journal-unreadable');
    }
    if (present) throw lifecycleRefusal(plan, 'legacy-journal');
  }
}

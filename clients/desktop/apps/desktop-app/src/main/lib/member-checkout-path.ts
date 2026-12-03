import { lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import {
  memberCheckoutDirName,
  type ConfiguredMember,
  presentMemberCheckoutDirName,
  readRecordedCheckouts,
  type RecordedCheckout,
  recordedMemberCheckoutDirName,
  sharedMemberCheckouts,
  type MemberCheckoutRepo,
} from '@canopy/core-runtime/node/workspace/member-checkouts';
import type { WorktreeData } from '@canopy/desktop-shared/types';
import { getWorkspaceWorktreeReposDir } from './paths';
import { isErrnoException } from './type-guards';
import {
  readWorkspaceConfigDetailed,
  readWorkspaceWorktrees,
  readWorkspaceWorktreesDetailed,
} from './workspace-persistence';

export interface MemberCheckoutRepairTarget<Repo> {
  dirName: string;
  repo: Repo;
  /**
   * Each served member with its own folder, `repos/<id>`: it reads that
   * folder while `dirName` is missing, and repair checks it whenever it
   * exists (an earlier repair added one per member). `dirName` itself where
   * the member has no other.
   */
  members: { repo: Repo; dirName: string }[];
}

/**
 * The `repos/` folders repair restores, each with the first of `repos` it
 * serves. With a usable creation record, each member's folder is the one
 * every reader resolves (`recordedMemberCheckoutDirName`), so a shared
 * checkout is added once; with none, as on develop, `repos/<id>` per member.
 */
export function memberCheckoutRepairTargets<Repo extends MemberCheckoutRepo>(
  configured: readonly ConfiguredMember[],
  repos: readonly Repo[],
  creation: unknown,
): MemberCheckoutRepairTarget<Repo>[] {
  const recorded = readRecordedCheckouts(creation);
  if (recorded === undefined)
    return repos.map((repo) => ({
      dirName: repo.id,
      repo,
      members: [{ repo, dirName: repo.id }],
    }));
  const targets = new Map<string, MemberCheckoutRepairTarget<Repo>>();
  for (const repo of repos) {
    const dirName = recordedMemberCheckoutDirName(
      configured,
      repo.id,
      recorded,
    );
    // Keyed by repository too, so a malformed record naming one folder for
    // two repositories still fails at that folder rather than skipping one.
    const key = JSON.stringify([dirName, resolve(repo.repoPath)]);
    const member = { repo, dirName: isValidId(repo.id) ? repo.id : dirName };
    const target = targets.get(key);
    if (target) target.members.push(member);
    else targets.set(key, { dirName, repo, members: [member] });
  }
  return [...targets.values()];
}

/** A worktree's row, read at most once however many members resolve. */
export function memberCheckoutRowReader(
  workspaceId: string,
  worktreeId: string,
): () => Promise<WorktreeData | undefined> {
  let row: Promise<WorktreeData | undefined> | undefined;
  return () =>
    (row ??= readWorkspaceWorktrees(workspaceId, {
      persistRemovalCleanup: false,
    })
      .then((rows) => rows.find((worktree) => worktree.uuid === worktreeId))
      .catch(() => undefined));
}

/**
 * A member's checkout in a multi-repo worktree, by
 * `presentMemberCheckoutDirName` when the worktree's row has a creation
 * record. With none, as before records: its own folder for a member that
 * shares no repository; else its own folder if present, else the raw-order
 * owner's when that is a valid id. `readConfiguredRepos` lists the raw
 * `workspace.json` members; the row is read only for a configured member. A
 * caller resolving several members passes one `memberCheckoutRowReader` as
 * `readRow`.
 */
export async function resolveMemberCheckoutPath(
  workspaceId: string,
  worktreeId: string,
  repoId: string,
  readConfiguredRepos: () => Promise<readonly MemberCheckoutRepo[]>,
  readRow: () => Promise<WorktreeData | undefined> = memberCheckoutRowReader(
    workspaceId,
    worktreeId,
  ),
): Promise<string> {
  const configuredRepos = await readConfiguredRepos().catch(
    (): readonly MemberCheckoutRepo[] => [],
  );
  const reposDir = getWorkspaceWorktreeReposDir(workspaceId, worktreeId);
  return join(
    reposDir,
    await memberCheckoutFolder(
      configuredRepos,
      repoId,
      async () => readRecordedCheckouts((await readRow())?.creation),
      memberFolderExists(() => reposDir),
    ),
  );
}

/**
 * The folder under `repos/` that `resolveMemberCheckoutPath` gives
 * `repoId`, from reads its caller supplies: the readers' lenient ones, or
 * `staleCheckoutUse`'s strict ones. `readRecorded` runs only for a
 * configured member.
 */
async function memberCheckoutFolder(
  configured: readonly MemberCheckoutRepo[],
  repoId: string,
  readRecorded: () => Promise<readonly RecordedCheckout[] | undefined>,
  exists: (dirName: string) => Promise<boolean>,
): Promise<string> {
  if (!configured.some(({ id }) => id === repoId)) return repoId;
  const recorded = await readRecorded();
  if (recorded !== undefined)
    return presentMemberCheckoutDirName(configured, repoId, recorded, exists);
  if (!sharedMemberCheckouts(configured).has(repoId)) return repoId;
  // No usable record: develop's rule, own folder else the raw-order owner.
  const owner = memberCheckoutDirName(configured, repoId);
  return (await exists(repoId)) || !isValidId(owner) ? repoId : owner;
}

export type StaleCheckoutUse =
  | { kind: 'unused' }
  | { kind: 'used'; memberName: string }
  | { kind: 'unknown'; reason: string; cause: unknown };

/**
 * Whether a configured member other than `dirName` itself reads
 * `repos/<dirName>` by `resolveMemberCheckoutPath`'s rule, so removing the
 * folder would delete that member's checkout. `dirName` may be a removed
 * member's id or a configured one (a suppressed member stays in settings).
 * `unused` only when every read the answer needs succeeded; any failure, or
 * a creation record the readers would skip as unusable, is `unknown`.
 */
export async function staleCheckoutUse(
  workspaceId: string,
  worktreeId: string,
  dirName: string,
): Promise<StaleCheckoutUse> {
  try {
    const member = await memberReadingStaleCheckout(
      workspaceId,
      worktreeId,
      dirName,
    );
    return member
      ? { kind: 'used', memberName: member.name }
      : { kind: 'unused' };
  } catch (error) {
    return {
      kind: 'unknown',
      reason: error instanceof Error ? error.message : String(error),
      cause: error instanceof UnreadForCheckoutUse ? error.detail : error,
    };
  }
}

/** A read `staleCheckoutUse` needed and could not make. */
class UnreadForCheckoutUse extends Error {
  constructor(
    message: string,
    readonly detail?: unknown,
  ) {
    super(message);
  }
}

/** Throws whenever a read cannot rule a member out; see `staleCheckoutUse`. */
async function memberReadingStaleCheckout(
  workspaceId: string,
  worktreeId: string,
  dirName: string,
): Promise<{ name: string } | undefined> {
  const settings = await readWorkspaceConfigDetailed(workspaceId).catch(
    (cause: unknown) => {
      throw new UnreadForCheckoutUse('project settings are unreadable', cause);
    },
  );
  if (settings.authority === 'unreadable')
    throw new UnreadForCheckoutUse(
      'project settings are unreadable',
      settings.unserved,
    );
  const configured = settings.config.repos;
  let recorded: Promise<RecordedCheckout[] | undefined> | undefined;
  const readRecorded = (): Promise<RecordedCheckout[] | undefined> =>
    (recorded ??= readRecordedStrictly(workspaceId, worktreeId));
  const reposDir = getWorkspaceWorktreeReposDir(workspaceId, worktreeId);
  const exists = (name: string): Promise<boolean> =>
    lstat(join(reposDir, name)).then(
      () => true,
      (error: unknown) => {
        if (isErrnoException(error) && error.code === 'ENOENT') return false;
        throw error;
      },
    );
  for (const member of configured) {
    // The member being removed; a suppressed one stays configured.
    if (member.id === dirName) continue;
    const memberDirName = await memberCheckoutFolder(
      configured,
      member.id,
      readRecorded,
      exists,
    );
    if (memberDirName === dirName) return member;
  }
  return undefined;
}

/**
 * The row's recorded checkouts as `memberCheckoutRowReader` would find
 * them, except that a read it would treat as no row or no record throws.
 * An absent list, or a complete one without the row, has no record.
 */
async function readRecordedStrictly(
  workspaceId: string,
  worktreeId: string,
): Promise<RecordedCheckout[] | undefined> {
  const list = await readWorkspaceWorktreesDetailed(workspaceId, {
    persistRemovalCleanup: false,
  }).catch((cause: unknown) => {
    throw new UnreadForCheckoutUse('the worktree list is unreadable', cause);
  });
  if (list.authority === 'unreadable')
    throw new UnreadForCheckoutUse(
      'the worktree list is unreadable',
      list.unserved,
    );
  const row = list.worktrees.find(({ uuid }) => uuid === worktreeId);
  // A partial list leaves out rows this version cannot read.
  if (row === undefined && list.authority === 'partial')
    throw new UnreadForCheckoutUse("the worktree's row is unreadable");
  const recorded = readRecordedCheckouts(row?.creation);
  if (recorded === undefined && row?.creation !== undefined)
    throw new UnreadForCheckoutUse(
      "the worktree's creation record is unreadable",
    );
  return recorded;
}

/**
 * Whether a folder under one worktree's `repos/` exists, for
 * `presentMemberCheckoutDirName`: each folder is looked up once, `reposDir`
 * only when one is, and a failure to compute or look up reads as missing.
 */
export function memberFolderExists(
  reposDir: () => string,
): (dirName: string) => Promise<boolean> {
  let dir: string | undefined;
  const found = new Map<string, Promise<boolean>>();
  return (dirName) => {
    let exists = found.get(dirName);
    if (exists === undefined) {
      exists = Promise.resolve()
        .then(() => lstat(join((dir ??= reposDir()), dirName)))
        .then(
          () => true,
          () => false,
        );
      found.set(dirName, exists);
    }
    return exists;
  };
}

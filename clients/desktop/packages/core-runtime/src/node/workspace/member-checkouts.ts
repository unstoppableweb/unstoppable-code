import { lstat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { isValidId } from '../identifiers';

export interface MemberCheckoutRepo {
  id: string;
  repoPath: string;
}

export interface MemberCheckout {
  dirName: string;
  repoPath: string;
  memberIds: string[];
}

function repositoryKey(repoPath: string): string {
  return resolve(repoPath);
}

export function sameRepositoryPath(a: string, b: string): boolean {
  return repositoryKey(a) === repositoryKey(b);
}

export function sharedFolderRepoRemovalMessage(repoId: string): string {
  return `Couldn't remove "${repoId}" because another worktree in this project uses the same folder. Nothing was removed.`;
}

export function memberCheckouts(
  repos: readonly MemberCheckoutRepo[],
): MemberCheckout[] {
  const groups = new Map<string, MemberCheckout>();
  for (const repo of repos) {
    const key = repositoryKey(repo.repoPath);
    const group = groups.get(key);
    if (group) group.memberIds.push(repo.id);
    else
      groups.set(key, {
        dirName: repo.id,
        repoPath: repo.repoPath,
        memberIds: [repo.id],
      });
  }
  return [...groups.values()];
}

export function memberCheckoutDirName(
  repos: readonly MemberCheckoutRepo[],
  repoId: string,
): string {
  const member = repos.find((repo) => repo.id === repoId);
  if (!member) return repoId;
  const key = repositoryKey(member.repoPath);
  return (
    repos.find((repo) => repositoryKey(repo.repoPath) === key)?.id ?? repoId
  );
}

export function sharedMemberCheckouts(
  repos: readonly MemberCheckoutRepo[],
): Map<string, MemberCheckout> {
  const shared = new Map<string, MemberCheckout>();
  for (const group of memberCheckouts(repos)) {
    if (group.memberIds.length < 2) continue;
    for (const id of group.memberIds) shared.set(id, group);
  }
  return shared;
}

export interface ConfiguredMember {
  readonly id: string;
  readonly repoPath: string | null;
}

export interface RecordedCheckout {
  repositoryPath: string;
  checkoutPath: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readRecordedCheckouts(
  creation: unknown,
): RecordedCheckout[] | undefined {
  if (!isRecord(creation) || !Array.isArray(creation.checkouts))
    return undefined;
  const checkouts: RecordedCheckout[] = [];
  for (const entry of creation.checkouts) {
    if (
      !isRecord(entry) ||
      typeof entry.repositoryPath !== 'string' ||
      typeof entry.checkoutPath !== 'string'
    )
      return undefined;
    checkouts.push({
      repositoryPath: entry.repositoryPath,
      checkoutPath: entry.checkoutPath,
    });
  }
  return checkouts;
}

export function withRecordedCheckoutRepository<Entry extends RecordedCheckout>(
  recorded: Entry[],
  checkoutPath: string,
  repositoryPath: string,
): Entry[] {
  const folder = resolve(checkoutPath);
  const key = repositoryKey(repositoryPath);
  let changed = false;
  const next = recorded.map((entry) => {
    if (
      resolve(entry.checkoutPath) !== folder ||
      repositoryKey(entry.repositoryPath) === key
    )
      return entry;
    changed = true;
    return { ...entry, repositoryPath };
  });
  return changed ? next : recorded;
}

function recordedCheckoutDirName(checkoutPath: string): string | undefined {
  if (basename(dirname(checkoutPath)) !== 'repos') return undefined;
  const dirName = basename(checkoutPath);
  return isValidId(dirName) ? dirName : undefined;
}

export function recordedMemberCheckoutDirName(
  configured: readonly ConfiguredMember[],
  repoId: string,
  recorded: readonly RecordedCheckout[] | undefined,
): string {
  const repoPath = configured.find(({ id }) => id === repoId)?.repoPath;
  if (recorded === undefined || repoPath === undefined || repoPath === null)
    return repoId;
  const key = repositoryKey(repoPath);
  const otherRepositoryIds = new Set(
    configured
      .filter(
        ({ repoPath }) => repoPath === null || repositoryKey(repoPath) !== key,
      )
      .map(({ id }) => id),
  );
  const dirNames = recorded.flatMap(({ repositoryPath, checkoutPath }) => {
    if (repositoryKey(repositoryPath) !== key) return [];
    const dirName = recordedCheckoutDirName(checkoutPath);
    return dirName === undefined || otherRepositoryIds.has(dirName)
      ? []
      : [dirName];
  });
  if (dirNames.includes(repoId)) return repoId;
  const group = sharedMemberCheckouts(
    configured.flatMap(({ id, repoPath }) =>
      repoPath === null ? [] : [{ id, repoPath }],
    ),
  ).get(repoId);
  if (!group) {
    const distinct = new Set(dirNames);
    return distinct.size === 1 ? (dirNames[0] ?? repoId) : repoId;
  }
  return dirNames[0] ?? (isValidId(group.dirName) ? group.dirName : repoId);
}

export async function presentMemberCheckoutDirName(
  configured: readonly ConfiguredMember[],
  repoId: string,
  recorded: readonly RecordedCheckout[] | undefined,
  exists: (dirName: string) => Promise<boolean>,
): Promise<string> {
  const dirName = recordedMemberCheckoutDirName(configured, repoId, recorded);
  if (dirName === repoId || !isValidId(repoId) || (await exists(dirName)))
    return dirName;
  return (await exists(repoId)) ? repoId : dirName;
}

export function recordsUnconfiguredCheckout(
  configuredIds: ReadonlySet<string>,
  recorded: readonly RecordedCheckout[] | undefined,
): boolean {
  return (recorded ?? []).some(({ checkoutPath }) => {
    const dirName = recordedCheckoutDirName(checkoutPath);
    return dirName !== undefined && !configuredIds.has(dirName);
  });
}

export function includedMemberCheckouts(
  repos: readonly MemberCheckoutRepo[],
  repoIds: Iterable<string>,
): MemberCheckout[] {
  const included = new Set(repoIds);
  return memberCheckouts(repos).filter((group) =>
    group.memberIds.some((id) => included.has(id)),
  );
}

export function memberCheckoutSweep<Repo extends MemberCheckoutRepo>(
  repos: readonly Repo[],
  repoIds: Iterable<string>,
): Repo[] {
  const included = new Set(repoIds);
  const owners = new Set(
    includedMemberCheckouts(repos, included).map((group) => group.dirName),
  );
  return repos.filter((repo) => included.has(repo.id) || owners.has(repo.id));
}

export async function memberCheckoutFolder(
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
  const owner = memberCheckoutDirName(configured, repoId);
  return (await exists(repoId)) || !isValidId(owner) ? repoId : owner;
}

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

export interface MemberCheckoutRepairTarget<Repo> {
  dirName: string;
  repo: Repo;
  members: { repo: Repo; dirName: string }[];
}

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
    const key = JSON.stringify([dirName, repositoryKey(repo.repoPath)]);
    const member = { repo, dirName: isValidId(repo.id) ? repo.id : dirName };
    const target = targets.get(key);
    if (target) target.members.push(member);
    else targets.set(key, { dirName, repo, members: [member] });
  }
  return [...targets.values()];
}

const MAX_SERVED_ID_LENGTH = 512;

export function daemonPlacesRepairTargets(
  configured: readonly {
    readonly id: string;
    readonly repoPath: string | null;
  }[],
  targets: readonly {
    readonly dirName: string;
    readonly repo: { readonly repoPath: string };
    readonly members: readonly {
      readonly dirName: string;
      readonly repo: { readonly repoPath: string };
    }[];
  }[],
): boolean {
  if (
    !configured.every(
      (repo) => isValidId(repo.id) && repo.id.length <= MAX_SERVED_ID_LENGTH,
    )
  )
    return false;
  const byId = new Map(configured.map((repo) => [repo.id, repo.repoPath]));
  const placed = (dirName: string, repoPath: string): boolean => {
    const configuredPath = byId.get(dirName);
    return (
      typeof configuredPath === 'string' &&
      sameRepositoryPath(configuredPath, repoPath)
    );
  };
  return targets.every(
    (target) =>
      placed(target.dirName, target.repo.repoPath) &&
      target.members.every((member) =>
        placed(member.dirName, member.repo.repoPath),
      ),
  );
}

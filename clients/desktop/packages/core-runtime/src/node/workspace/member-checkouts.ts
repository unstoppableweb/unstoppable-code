import { lstat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { isValidId } from '../identifiers';

/*
 * Members of a multi-repo project that share one repository share one checkout
 * per worktree: Git refuses one branch in two worktrees of a repository. The
 * first member in config order owns the group, and the group's checkout sits
 * at `repos/<ownerId>`. Ownership spans every configured member, not just a
 * worktree's included ones, so an alias-only worktree still uses the owner's
 * folder name. Create places a checkout by this; readers take an existing
 * worktree's folder from its record (`recordedMemberCheckoutDirName`), since
 * a later reorder moves the owner, falling back to the member's own folder
 * only when the recorded one is missing (`presentMemberCheckoutDirName`).
 */

export interface MemberCheckoutRepo {
  id: string;
  repoPath: string;
}

export interface MemberCheckout {
  /** The owner member's id: the checkout's folder name under `repos/`. */
  dirName: string;
  /** The owner member's repository path. */
  repoPath: string;
  /** Every member in the group, in config order; the owner is first. */
  memberIds: string[];
}

/** Matches the repository-path comparisons elsewhere: resolved, no case folding. */
function repositoryKey(repoPath: string): string {
  return resolve(repoPath);
}

/**
 * Whether two repository paths name the same repository, by
 * {@link repositoryKey}'s rule. Every repository comparison repair makes
 * goes through it, so admission and the checks around each add agree.
 */
export function sameRepositoryPath(a: string, b: string): boolean {
  return repositoryKey(a) === repositoryKey(b);
}

/** One entry per distinct repository, in config order of each group's owner. */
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

/** The checkout folder name for a member: its owner's id, or `repoId` when unknown. */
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

/**
 * Each member of a group of two or more, keyed by member id. A member that
 * shares no repository is absent, so its checkout is its own folder.
 */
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

/** A configured member; a null `repoPath` is one the reader could not use. */
export interface ConfiguredMember {
  readonly id: string;
  readonly repoPath: string | null;
}

/** One checkout a worktree's create recorded (`creation.checkouts`). */
export interface RecordedCheckout {
  repositoryPath: string;
  checkoutPath: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * A worktree row's recorded checkouts from its `creation`; undefined when it
 * has no usable record (no `creation`, no `checkouts` list, or any malformed
 * entry), so its members resolve as before the record existed.
 */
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

/**
 * `recorded` with the entry for `checkoutPath` naming `repositoryPath`, or
 * `recorded` itself when no entry is for that folder or it already names that
 * repository. Folders compare as resolved host paths; no entry is added.
 */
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

/** The `<x>` of a recorded `…/repos/<x>`, when `x` is a valid id. */
function recordedCheckoutDirName(checkoutPath: string): string | undefined {
  if (basename(dirname(checkoutPath)) !== 'repos') return undefined;
  const dirName = basename(checkoutPath);
  return isValidId(dirName) ? dirName : undefined;
}

/**
 * The folder under `repos/` holding a member's checkout in one worktree, from
 * the checkouts its create recorded, the rule every reader shares. Only
 * `<x>` is taken from a recorded path, and only joined under the current
 * `repos/`. `configured` is the raw `workspace.json` member list.
 *
 * - A row with no record, or an unknown or unusable member: `repoId`.
 * - The recorded `repos/<x>` entries for the member's repository, minus any
 *   `x` that is a configured member of another repository: `repoId` if
 *   listed.
 * - A member in no group of two or more (its group's other members were
 *   removed): the one `x` listed, else `repoId`.
 * - A grouped member: the first `x` listed, else (a checkout added after
 *   create) the owner in `configured` order.
 */
export function recordedMemberCheckoutDirName(
  configured: readonly ConfiguredMember[],
  repoId: string,
  recorded: readonly RecordedCheckout[] | undefined,
): string {
  const repoPath = configured.find(({ id }) => id === repoId)?.repoPath;
  // The record is trusted as is: no folder outside it is searched.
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
  // Raw order, as source-change apply and the daemon choose the owner.
  return dirNames[0] ?? (isValidId(group.dirName) ? group.dirName : repoId);
}

/**
 * `recordedMemberCheckoutDirName`, except that a member whose resolved folder
 * is missing keeps its own `repos/<id>` when that exists: before CAN-8357,
 * repair added each member there whatever the record said. Never another
 * member's folder. `exists` takes a folder name under the worktree's `repos/`.
 */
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

/**
 * Whether a record lists a `repos/<x>` folder that is no configured member's
 * id. For a member in no group of two or more, only such a folder (left by a
 * removed member) makes `recordedMemberCheckoutDirName` differ from its id.
 */
export function recordsUnconfiguredCheckout(
  configuredIds: ReadonlySet<string>,
  recorded: readonly RecordedCheckout[] | undefined,
): boolean {
  return (recorded ?? []).some(({ checkoutPath }) => {
    const dirName = recordedCheckoutDirName(checkoutPath);
    return dirName !== undefined && !configuredIds.has(dirName);
  });
}

/** The groups holding any of `repoIds`, each once, in owner config order. */
export function includedMemberCheckouts(
  repos: readonly MemberCheckoutRepo[],
  repoIds: Iterable<string>,
): MemberCheckout[] {
  const included = new Set(repoIds);
  return memberCheckouts(repos).filter((group) =>
    group.memberIds.some((id) => included.has(id)),
  );
}

/**
 * The members whose own `repos/<id>` folders teardown visits, in config order:
 * each included member, and each included group's owner. A row created
 * before grouping may hold an alias's folder; a grouped row holds the owner's.
 */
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

/**
 * The folder under `repos/` a reader gives `repoId`, from reads its caller
 * supplies: the readers' lenient ones, or `staleCheckoutUse`'s strict ones.
 * `readRecorded` runs only for a configured member.
 */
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
  // No usable record: develop's rule, own folder else the raw-order owner.
  const owner = memberCheckoutDirName(configured, repoId);
  return (await exists(repoId)) || !isValidId(owner) ? repoId : owner;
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
    const key = JSON.stringify([dirName, repositoryKey(repo.repoPath)]);
    const member = { repo, dirName: isValidId(repo.id) ? repo.id : dirName };
    const target = targets.get(key);
    if (target) target.members.push(member);
    else targets.set(key, { dirName, repo, members: [member] });
  }
  return [...targets.values()];
}

/** The longest id the daemon's scope reader serves. */
const MAX_SERVED_ID_LENGTH = 512;

/**
 * Whether the daemon places every folder repair restores as the desktop does
 * (CAN-10303): each folder is a configured member's, made from that member's
 * repository. The daemon's add places a member checkout by its configured id
 * only, and its scope reader refuses a workspace with any member id it can't
 * serve, selected or not, so every configured id must be one it serves.
 */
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

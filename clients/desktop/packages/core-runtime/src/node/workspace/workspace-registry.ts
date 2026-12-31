import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';
import type { WorkspaceType } from '@canopy/protocol/workspace-type';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isValidId } from '../identifiers';
import type { MemberCheckout } from './member-checkouts';

/** Each member of a group sharing one repository, keyed by member id. */
export type SharedMemberCheckouts = ReadonlyMap<string, MemberCheckout>;

/**
 * Worktree UUID → member id → its checkout folder under `repos/`, for each
 * member whose folder is not its own id; every listed worktree has an entry.
 */
export type MemberCheckoutDirs = ReadonlyMap<
  string,
  ReadonlyMap<string, string>
>;

/** One sidebar read's folders; `complete` is false when it left rows out. */
export interface MemberCheckoutDirsRead {
  readonly dirs: MemberCheckoutDirs;
  readonly complete: boolean;
}

const workspaceTypes = new Map<string, WorkspaceType>();
const workspaceRoots = new Map<string, string | null>();
// Only workspaces with a shared group, so others pay one failed lookup.
const workspaceSharedMembers = new Map<string, SharedMemberCheckouts>();
// Only workspaces with a shared group, a member outside its own folder, or a
// partial or unreadable last read.
const workspaceCheckoutDirs = new Map<string, MemberCheckoutDirsRead>();
let storageRoot: string | undefined;
let generation = 0;
let sequence = 0;
let publishedSequence = 0;
let confirmedIndexSequence = 0;
let completeIndex = false;

export function resetWorkspaceRegistry(): void {
  workspaceTypes.clear();
  workspaceRoots.clear();
  workspaceSharedMembers.clear();
  workspaceCheckoutDirs.clear();
  completeIndex = false;
  generation++;
}

export function useWorkspaceRegistryRoot(root: string): void {
  if (storageRoot !== undefined && storageRoot !== root)
    resetWorkspaceRegistry();
  storageRoot = root;
}

export function beginWorkspaceRegistryRead(root: string): {
  generation: number;
  sequence: number;
} {
  useWorkspaceRegistryRoot(root);
  return { generation, sequence: ++sequence };
}

/**
 * Publishes index membership and only the roots and shared members this read
 * or commit decided.
 */
export function publishWorkspaceRegistry(
  read: ReturnType<typeof beginWorkspaceRegistryRead>,
  types: Map<string, WorkspaceType>,
  roots: ReadonlyMap<string, string | null>,
  options: {
    completeIndex: boolean;
    /** An entry, empty when nothing is shared, per workspace whose members were decided. */
    sharedMembers?: ReadonlyMap<string, SharedMemberCheckouts>;
    /**
     * Read from disk only, never a committed write's renderer rows. A complete
     * read replaces the workspace's folders whole; a partial one updates the
     * worktrees it listed and keeps the rest.
     */
    checkoutDirs?: ReadonlyMap<string, MemberCheckoutDirsRead>;
    indexOnly?: boolean;
    committed?: boolean;
    removedIds?: readonly string[];
  },
): boolean {
  if (read.generation !== generation) return false;
  const nextSequence = options.committed ? ++sequence : read.sequence;
  if (nextSequence <= publishedSequence) return false;
  if (options.indexOnly || nextSequence <= confirmedIndexSequence) {
    const sameIndex =
      completeIndex &&
      options.completeIndex &&
      types.size === workspaceTypes.size &&
      [...types].every(([id, type]) => workspaceTypes.get(id) === type);
    if (nextSequence <= confirmedIndexSequence && !sameIndex) return false;
    if (options.indexOnly && sameIndex) {
      confirmedIndexSequence = Math.max(confirmedIndexSequence, nextSequence);
      return false;
    }
  }
  if (options.indexOnly && options.completeIndex && !completeIndex) {
    confirmedIndexSequence = nextSequence;
  } else {
    publishedSequence = nextSequence;
  }
  completeIndex = options.completeIndex;
  if (options.completeIndex) registerWorkspaceTypes(types);
  else {
    for (const id of options.removedIds ?? []) {
      workspaceTypes.delete(id);
      forgetWorkspaceDecisions(id);
    }
    for (const [id, type] of types) {
      if (workspaceTypes.get(id) !== type) forgetWorkspaceDecisions(id);
      workspaceTypes.set(id, type);
    }
  }
  for (const [id, root] of roots) {
    if (types.has(id)) workspaceRoots.set(id, root);
  }
  for (const [id, members] of options.sharedMembers ?? []) {
    if (!types.has(id)) continue;
    if (members.size > 0) workspaceSharedMembers.set(id, members);
    else workspaceSharedMembers.delete(id);
  }
  for (const [id, read] of options.checkoutDirs ?? []) {
    if (!types.has(id)) continue;
    if (read.complete) {
      if (read.dirs.size > 0) workspaceCheckoutDirs.set(id, read);
      else workspaceCheckoutDirs.delete(id);
      continue;
    }
    const kept = workspaceCheckoutDirs.get(id)?.dirs ?? new Map();
    workspaceCheckoutDirs.set(id, {
      dirs: new Map([...kept, ...read.dirs]),
      complete: false,
    });
  }
  return true;
}

/**
 * Publishes one just-reserved worktree's member folders (each member not in
 * its own folder) from the checkouts its create recorded (CAN-4097 L5-2b), so
 * lookups before the next sidebar read serve them, not the owner fallback.
 * Only a workspace the registry knows as multi-repo. It merges into the last
 * read like a partial read's row, without a sequence of its own: the next
 * read replaces or merges it by the usual rules, and a disk read of the row
 * finds the same folders.
 */
export function publishCreatedWorktreeCheckoutDirs(
  workspaceId: string,
  worktreeId: string,
  dirs: ReadonlyMap<string, string>,
): void {
  if (workspaceTypes.get(workspaceId) !== 'multi-repo') return;
  const read = workspaceCheckoutDirs.get(workspaceId);
  // No entry and nothing moved already serves each member's own folder.
  if (!read && dirs.size === 0) return;
  workspaceCheckoutDirs.set(workspaceId, {
    dirs: new Map([...(read?.dirs ?? []), [worktreeId, dirs]]),
    complete: read?.complete ?? true,
  });
}

function forgetWorkspaceDecisions(id: string): void {
  workspaceRoots.delete(id);
  workspaceSharedMembers.delete(id);
  workspaceCheckoutDirs.delete(id);
}

/**
 * The folder under `repos/` holding a member's checkout in one worktree: the
 * one a sidebar read published from the worktree's record; for a worktree
 * the last complete read did not list, its group's owner when that is a valid
 * id; else `repoId`.
 */
export function getMemberCheckoutDirName(
  workspaceId: string,
  worktreeId: string,
  repoId: string,
): string {
  const read = workspaceCheckoutDirs.get(workspaceId);
  const published = read?.dirs.get(worktreeId);
  if (published) return published.get(repoId) ?? repoId;
  // A partial or unreadable read's missing row may be an existing worktree.
  if (read?.complete === false) return repoId;
  // Only for a worktree created since that read: create's owner, in the
  // effective order it used.
  const owner = workspaceSharedMembers.get(workspaceId)?.get(repoId)?.dirName;
  return owner !== undefined && isValidId(owner) ? owner : repoId;
}

export function hasCompleteWorkspaceRegistryIndex(): boolean {
  return completeIndex;
}

/** A null root is managed; an undefined root has not been established. */
export function getCoworkRootDecision(id: string): string | null | undefined {
  return workspaceTypes.get(id) === 'cowork'
    ? workspaceRoots.get(id)
    : undefined;
}

export function getWorkspaceType(id: string): WorkspaceType | null {
  return workspaceTypes.get(id) ?? null;
}

/** The workspaces registered from the last sidebar read or write. */
export function listRegisteredWorkspaceIds(): string[] {
  return Array.from(workspaceTypes.keys());
}
export function isMultiRepoWorkspace(id: string): boolean {
  return workspaceTypes.get(id) === 'multi-repo';
}
export function isCoworkWorkspace(id: string): boolean {
  // The legacy standalone-chat sentinel is a cowork context. It is aliased
  // here (accessor-level) rather than registered, so it survives the
  // clear/rebuild that registerWorkspaceTypes performs on every sidebar
  // read/write. getWorkspaceType intentionally does NOT alias it — resolve-
  // worktree.ts relies on getWorkspaceType(sentinel) === null for its branch
  // ordering. Real cowork workspace ids (Phase 3+) resolve via the map.
  return (
    id === STANDALONE_CHAT_PROJECT_ID || workspaceTypes.get(id) === 'cowork'
  );
}

const TYPED_STEER_WORKSPACE_TYPES: ReadonlySet<WorkspaceType> = new Set([
  'cowork',
  'single-repo',
  'multi-repo',
]);

/**
 * Whether a person's typed send in `id`'s chats may steer a running turn
 * (CAN-10287): a Cowork chat or a worktree chat of a Code project. An
 * allow-list of registered types, so Bot, App Advisor, Code Review, plan and
 * other sentinel scopes, which are never registered, are not admitted here;
 * the queue service admits the Orchestrator on its own (CAN-8542).
 */
export function isTypedSteerWorkspace(id: string): boolean {
  const type = workspaceTypes.get(id);
  return (
    id === STANDALONE_CHAT_PROJECT_ID ||
    (type !== undefined && TYPED_STEER_WORKSPACE_TYPES.has(type))
  );
}

/**
 * Whether an id addresses a workspace whose chats are grouped into Work
 * Entries. Bots are intentionally not treated as cowork: they share the entry
 * registry model but have different cwd, prompt, and workspace-item routing.
 */
export function isWorkEntryWorkspace(id: string): boolean {
  return isBotProjectId(id) || isCoworkWorkspace(id);
}

export function registerWorkspaceTypes(
  nextWorkspaceTypes: Map<string, WorkspaceType>,
): void {
  for (const [id, type] of workspaceTypes) {
    if (nextWorkspaceTypes.get(id) !== type) forgetWorkspaceDecisions(id);
  }
  workspaceTypes.clear();
  nextWorkspaceTypes.forEach((type, id) => {
    workspaceTypes.set(id, type);
  });
}

/**
 * Supplies fixture paths for tests without a persisted sidebar.
 */
export function registerWorkspaceExternalPaths(
  nextExternalPaths: Map<string, string>,
): void {
  workspaceRoots.clear();
  workspaceSharedMembers.clear();
  workspaceCheckoutDirs.clear();
  nextExternalPaths.forEach((externalPath, id) => {
    workspaceRoots.set(id, externalPath);
  });
}

/**
 * Returns the registered external directory for a workspace id, or `null`
 * when no external directory is known. Cowork writers must separately
 * require an authoritative root decision before using a managed home.
 */
export function getWorkspaceExternalPath(id: string): string | null {
  return workspaceRoots.get(id) ?? null;
}

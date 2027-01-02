import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';
import type { WorkspaceType } from '@canopy/protocol/workspace-type';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { isValidId } from '../identifiers';
import type { MemberCheckout } from './member-checkouts';

export type SharedMemberCheckouts = ReadonlyMap<string, MemberCheckout>;

export type MemberCheckoutDirs = ReadonlyMap<
  string,
  ReadonlyMap<string, string>
>;

export interface MemberCheckoutDirsRead {
  readonly dirs: MemberCheckoutDirs;
  readonly complete: boolean;
}

const workspaceTypes = new Map<string, WorkspaceType>();
const workspaceRoots = new Map<string, string | null>();
const workspaceSharedMembers = new Map<string, SharedMemberCheckouts>();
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

export function publishWorkspaceRegistry(
  read: ReturnType<typeof beginWorkspaceRegistryRead>,
  types: Map<string, WorkspaceType>,
  roots: ReadonlyMap<string, string | null>,
  options: {
    completeIndex: boolean;
    sharedMembers?: ReadonlyMap<string, SharedMemberCheckouts>;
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

export function publishCreatedWorktreeCheckoutDirs(
  workspaceId: string,
  worktreeId: string,
  dirs: ReadonlyMap<string, string>,
): void {
  if (workspaceTypes.get(workspaceId) !== 'multi-repo') return;
  const read = workspaceCheckoutDirs.get(workspaceId);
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

export function getMemberCheckoutDirName(
  workspaceId: string,
  worktreeId: string,
  repoId: string,
): string {
  const read = workspaceCheckoutDirs.get(workspaceId);
  const published = read?.dirs.get(worktreeId);
  if (published) return published.get(repoId) ?? repoId;
  if (read?.complete === false) return repoId;
  const owner = workspaceSharedMembers.get(workspaceId)?.get(repoId)?.dirName;
  return owner !== undefined && isValidId(owner) ? owner : repoId;
}

export function hasCompleteWorkspaceRegistryIndex(): boolean {
  return completeIndex;
}

export function getCoworkRootDecision(id: string): string | null | undefined {
  return workspaceTypes.get(id) === 'cowork'
    ? workspaceRoots.get(id)
    : undefined;
}

export function getWorkspaceType(id: string): WorkspaceType | null {
  return workspaceTypes.get(id) ?? null;
}

export function listRegisteredWorkspaceIds(): string[] {
  return Array.from(workspaceTypes.keys());
}
export function isMultiRepoWorkspace(id: string): boolean {
  return workspaceTypes.get(id) === 'multi-repo';
}
export function isCoworkWorkspace(id: string): boolean {
  return (
    id === STANDALONE_CHAT_PROJECT_ID || workspaceTypes.get(id) === 'cowork'
  );
}

const TYPED_STEER_WORKSPACE_TYPES: ReadonlySet<WorkspaceType> = new Set([
  'cowork',
  'single-repo',
  'multi-repo',
]);

export function isTypedSteerWorkspace(id: string): boolean {
  const type = workspaceTypes.get(id);
  return (
    id === STANDALONE_CHAT_PROJECT_ID ||
    (type !== undefined && TYPED_STEER_WORKSPACE_TYPES.has(type))
  );
}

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

export function getWorkspaceExternalPath(id: string): string | null {
  return workspaceRoots.get(id) ?? null;
}

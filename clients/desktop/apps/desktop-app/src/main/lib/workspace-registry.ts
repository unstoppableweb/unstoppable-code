import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/desktop-shared/types';
import type { WorkspaceType } from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';

const workspaceTypes = new Map<string, WorkspaceType>();
const workspaceRoots = new Map<string, string | null>();
let storageRoot: string | undefined;
let generation = 0;
let sequence = 0;
let publishedSequence = 0;
let confirmedIndexSequence = 0;
let completeIndex = false;

export function resetWorkspaceRegistry(): void {
  workspaceTypes.clear();
  workspaceRoots.clear();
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

/** Publishes index membership and only the roots this read or commit decided. */
export function publishWorkspaceRegistry(
  read: ReturnType<typeof beginWorkspaceRegistryRead>,
  types: Map<string, WorkspaceType>,
  roots: ReadonlyMap<string, string | null>,
  options: {
    completeIndex: boolean;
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
      workspaceRoots.delete(id);
    }
    for (const [id, type] of types) {
      if (workspaceTypes.get(id) !== type) workspaceRoots.delete(id);
      workspaceTypes.set(id, type);
    }
  }
  for (const [id, root] of roots) {
    if (types.has(id)) workspaceRoots.set(id, root);
  }
  return true;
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
    if (nextWorkspaceTypes.get(id) !== type) workspaceRoots.delete(id);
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

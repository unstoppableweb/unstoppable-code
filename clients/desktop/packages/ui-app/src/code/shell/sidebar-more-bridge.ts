import { useSyncExternalStore } from 'react';
import type { SnapshotWorktree } from './worktree-status';

export type SidebarHiddenWorktreeRequest =
  | {
      readonly kind: 'open' | 'unhide';
      readonly workspaceLocalId: string;
      readonly worktreeLocalId: string;
    }
  | {
      readonly kind: 'remove';
      readonly workspaceLocalId: string;
      readonly worktreeLocalId: string;
      readonly mode: 'archive' | 'delete';
    };

export interface SidebarHiddenWorktreeAbilities {
  readonly unhide: boolean;
  readonly archive: boolean;
  readonly delete: boolean;
  readonly removalLocked: boolean;
}

export interface SidebarHiddenWorktreeEntry {
  readonly worktree: SnapshotWorktree;
  readonly label: string;
  readonly abilities: SidebarHiddenWorktreeAbilities;
}

export interface SidebarMoreWorkspace {
  readonly name: string;
  readonly unitLabelPlural: string;
  readonly hidden: readonly SidebarHiddenWorktreeEntry[];
}

type RequestHandler = (request: SidebarHiddenWorktreeRequest) => void;

const EMPTY_HIDDEN: readonly SidebarHiddenWorktreeEntry[] = Object.freeze([]);
let workspacesById: ReadonlyMap<string, SidebarMoreWorkspace> = new Map();
const listeners = new Set<() => void>();
let handler: RequestHandler | null = null;
let attached = false;

function sameEntries(
  a: readonly SidebarHiddenWorktreeEntry[],
  b: readonly SidebarHiddenWorktreeEntry[],
): boolean {
  return (
    a.length === b.length &&
    a.every((entry, index) => {
      const other = b[index];
      return (
        other !== undefined &&
        entry.worktree === other.worktree &&
        entry.label === other.label &&
        entry.abilities.unhide === other.abilities.unhide &&
        entry.abilities.archive === other.abilities.archive &&
        entry.abilities.delete === other.abilities.delete &&
        entry.abilities.removalLocked === other.abilities.removalLocked
      );
    })
  );
}

function sameWorkspace(
  a: SidebarMoreWorkspace,
  b: SidebarMoreWorkspace,
): boolean {
  return (
    a.name === b.name &&
    a.unitLabelPlural === b.unitLabelPlural &&
    sameEntries(a.hidden, b.hidden)
  );
}

export function publishSidebarMoreWorkspaces(
  next: ReadonlyMap<string, SidebarMoreWorkspace>,
): void {
  const merged = new Map<string, SidebarMoreWorkspace>();
  let changed = next.size !== workspacesById.size;
  for (const [workspaceLocalId, workspace] of next) {
    const previous = workspacesById.get(workspaceLocalId);
    if (previous !== undefined && sameWorkspace(previous, workspace)) {
      merged.set(workspaceLocalId, previous);
    } else {
      merged.set(workspaceLocalId, workspace);
      changed = true;
    }
  }
  if (!changed) return;
  workspacesById = merged;
  notify();
}

function notify(): void {
  for (const listener of listeners) listener();
}

export function registerSidebarHiddenWorktreeHandler(
  next: RequestHandler,
): () => void {
  handler = next;
  attached = true;
  notify();
  return () => {
    if (handler !== next) return;
    attached = false;
    notify();
  };
}

export function requestSidebarHiddenWorktreeAction(
  request: SidebarHiddenWorktreeRequest,
): boolean {
  if (handler === null) return false;
  if (request.kind !== 'open' && !attached) return false;
  handler(request);
  return true;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSidebarMoreWorkspace(
  workspaceLocalId: string,
): SidebarMoreWorkspace | undefined {
  return useSyncExternalStore(
    subscribe,
    () => workspacesById.get(workspaceLocalId),
    () => undefined,
  );
}

export function useSidebarHiddenWorktrees(
  workspaceLocalId: string,
): readonly SidebarHiddenWorktreeEntry[] {
  return useSidebarMoreWorkspace(workspaceLocalId)?.hidden ?? EMPTY_HIDDEN;
}

export function useSidebarHiddenWorktreeRemovalAvailable(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => attached,
    () => false,
  );
}

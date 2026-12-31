import { useSyncExternalStore } from 'react';
import type {
  RemoteControlCodeViewerSelection,
  RemoteControlFileReadPayload,
} from '@canopy/protocol/remote-control/shell';

let selections: ReadonlyMap<string, RemoteControlCodeViewerSelection> =
  new Map();
const listeners = new Set<() => void>();

function publish(
  next: ReadonlyMap<string, RemoteControlCodeViewerSelection>,
): void {
  selections = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function readWorktreeCodeSelections(): ReadonlyMap<
  string,
  RemoteControlCodeViewerSelection
> {
  return selections;
}

export function useWorktreeCodeSelections(): ReadonlyMap<
  string,
  RemoteControlCodeViewerSelection
> {
  return useSyncExternalStore(
    subscribe,
    readWorktreeCodeSelections,
    readWorktreeCodeSelections,
  );
}

export function setWorktreeCodeSelection(
  worktreeKey: string,
  selection: RemoteControlCodeViewerSelection | null,
): void {
  if (
    selection === null
      ? !selections.has(worktreeKey)
      : selections.get(worktreeKey) === selection
  )
    return;
  const next = new Map(selections);
  if (selection === null) next.delete(worktreeKey);
  else next.set(worktreeKey, selection);
  publish(next);
}

export function keepSessionCodeSelections(sessionId: string): void {
  const prefix = `${sessionId}:`;
  if ([...selections.keys()].every((key) => key.startsWith(prefix))) return;
  publish(new Map([...selections].filter(([key]) => key.startsWith(prefix))));
}

export function renamedFileSelection(
  selection: RemoteControlCodeViewerSelection,
  from: RemoteControlFileReadPayload,
  toRelativePath: string,
): RemoteControlCodeViewerSelection | null {
  if (selection.kind !== 'file') return null;
  const { request } = selection;
  const rootOf = (payload: RemoteControlFileReadPayload): string =>
    payload.fileRootLocalId ?? payload.repoId ?? '';
  if (
    request.projectId !== from.projectId ||
    request.worktreeId !== from.worktreeId ||
    rootOf(request) !== rootOf(from) ||
    (request.relativePath !== from.relativePath &&
      !request.relativePath.startsWith(`${from.relativePath}/`))
  )
    return null;
  const relativePath =
    toRelativePath + request.relativePath.slice(from.relativePath.length);
  return {
    kind: 'file',
    title: relativePath.slice(relativePath.lastIndexOf('/') + 1),
    request: { ...request, relativePath },
  };
}

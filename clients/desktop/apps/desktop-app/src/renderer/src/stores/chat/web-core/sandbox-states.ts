import type { CoreChatSandbox } from '@canopy/protocol/canopy-core';
import { create } from 'zustand';

export type CloudSandboxState = CoreChatSandbox['state'];

interface SandboxStates {
  readonly byChat: Readonly<Record<string, CloudSandboxState>>;
  readonly byWorktree: Readonly<Record<string, WorktreeSandbox>>;
  readonly set: (
    key: string,
    state: CloudSandboxState,
    revision?: number,
  ) => void;
  readonly clear: () => void;
}

interface WorktreeSandbox {
  readonly state: CloudSandboxState;
  readonly revision: number | null;
}

function worktreeOfKey(key: string): string | null {
  const last = key.lastIndexOf('/');
  return last > 0 ? key.slice(0, last) : null;
}

export const useCloudSandboxStateStore = create<SandboxStates>((set) => ({
  byChat: {},
  byWorktree: {},
  set: (key, next, revision): void =>
    set((state) => {
      const worktree = worktreeOfKey(key);
      const held = worktree === null ? undefined : state.byWorktree[worktree];
      const newer =
        worktree !== null &&
        (held === undefined ||
          revision === undefined ||
          held.revision === null ||
          revision >= held.revision);
      const byWorktree =
        newer && (held?.state !== next || held.revision !== (revision ?? null))
          ? {
              ...state.byWorktree,
              [worktree]: { state: next, revision: revision ?? null },
            }
          : state.byWorktree;
      if (state.byChat[key] === next && byWorktree === state.byWorktree)
        return state;
      return { byChat: { ...state.byChat, [key]: next }, byWorktree };
    }),
  clear: (): void => set({ byChat: {}, byWorktree: {} }),
}));

export function useCloudWorktreeSandboxState(
  projectId: string | null,
  worktreeId: string | null,
): CloudSandboxState | null {
  return useCloudSandboxStateStore((state) =>
    projectId === null || worktreeId === null
      ? null
      : (state.byWorktree[`${projectId}/${worktreeId}`]?.state ?? null),
  );
}

export function useCloudSandboxState(
  key: string | null,
): CloudSandboxState | null {
  return useCloudSandboxStateStore((state) =>
    key === null ? null : (state.byChat[key] ?? null),
  );
}

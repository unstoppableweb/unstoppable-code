import { create } from 'zustand';

interface CodeGraphBuildState {
  building: Record<string, boolean>;
  setBuilding: (
    projectId: string,
    worktreeId: string,
    building: boolean,
  ) => void;
}

function buildKey(projectId: string, worktreeId: string): string {
  return `${projectId}/${worktreeId}`;
}

export const useCodeGraphBuildStore = create<CodeGraphBuildState>((set) => ({
  building: {},
  setBuilding: (projectId, worktreeId, building): void => {
    const key = buildKey(projectId, worktreeId);
    set((state) => {
      if (building) {
        if (state.building[key] === true) {
          return state;
        }
        return { building: { ...state.building, [key]: true } };
      }
      if (!(key in state.building)) {
        return state;
      }
      const next = { ...state.building };
      delete next[key];
      return { building: next };
    });
  },
}));

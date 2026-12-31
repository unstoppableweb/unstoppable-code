import { create } from 'zustand';

export interface RunCommentsTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
  title: string;
}

interface RunCommentsState {
  target: RunCommentsTarget | null;
  open: (target: RunCommentsTarget) => void;
  close: () => void;
}

export const useRunCommentsStore = create<RunCommentsState>((set) => ({
  target: null,
  open: (target): void => set({ target }),
  close: (): void => set({ target: null }),
}));

export function openRunComments(target: RunCommentsTarget): void {
  useRunCommentsStore.getState().open(target);
}

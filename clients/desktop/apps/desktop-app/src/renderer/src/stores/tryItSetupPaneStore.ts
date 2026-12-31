import { create } from 'zustand';

export interface TryItSetupPane {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly attempt: object;
  readonly url: string;
  readonly capabilityName: string;
  readonly onClose: () => void;
  readonly onError: () => void;
}

interface TryItSetupPaneState {
  pane: TryItSetupPane | null;
  reservation: object | null;
  reserve: (attempt: object) => boolean;
  release: (attempt: object) => void;
  open: (pane: TryItSetupPane) => boolean;
  close: (attempt: object) => void;
}

export const useTryItSetupPaneStore = create<TryItSetupPaneState>(
  (set, get) => ({
    pane: null,
    reservation: null,
    reserve: (attempt): boolean => {
      if (get().reservation !== null && get().reservation !== attempt)
        return false;
      set({ reservation: attempt });
      return true;
    },
    release: (attempt): void => {
      if (get().reservation === attempt) set({ reservation: null });
    },
    open: (pane): boolean => {
      if (!get().reserve(pane.attempt)) return false;
      const current = get().pane;
      if (current && current.attempt !== pane.attempt) return false;
      set({ pane });
      return true;
    },
    close: (attempt): void => {
      if (get().pane?.attempt === attempt) set({ pane: null });
      get().release(attempt);
    },
  }),
);

export function useTryItSetupPane(target: {
  projectId: string;
  worktreeId: string;
  chatId: string;
}): TryItSetupPane | null {
  return useTryItSetupPaneStore((state) =>
    state.pane &&
    state.pane.projectId === target.projectId &&
    state.pane.worktreeId === target.worktreeId &&
    state.pane.chatId === target.chatId
      ? state.pane
      : null,
  );
}

import { create } from 'zustand';
import type { ExternalProjectProvider } from '@canopy/desktop-shared/types';
import type { ImportProjectsPhase } from '@/components/import-projects/ImportProjectsPanel';

export type ImportProjectsSource =
  | 'settings'
  | 'checklist'
  | 'invite'
  | 'app-advisor'
  | 'command';

export interface ImportProjectsModalTarget {
  source: ImportProjectsSource;
  providers?: ExternalProjectProvider[];
}

interface ImportProjectsModalStore {
  target: ImportProjectsModalTarget | null;
  openCount: number;
  phase: ImportProjectsPhase | null;
  open: (target: ImportProjectsModalTarget) => void;
  close: () => void;
  setPhase: (phase: ImportProjectsPhase) => void;
}

export const useImportProjectsModalStore = create<ImportProjectsModalStore>(
  (set) => ({
    target: null,
    openCount: 0,
    phase: null,
    open: (target): void =>
      set((state) => ({
        target,
        phase: 'scanning',
        openCount: state.openCount + 1,
      })),
    close: (): void => set({ target: null, phase: null }),
    setPhase: (phase): void => set({ phase }),
  }),
);

export function openImportProjectsModal(
  target: ImportProjectsModalTarget = { source: 'command' },
): void {
  useImportProjectsModalStore.getState().open(target);
}

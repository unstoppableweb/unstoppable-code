import { create } from 'zustand';

interface SidebarPageHandoffStore {
  active: boolean;
  coversMainShell: boolean;
  setActive: (active: boolean, options?: { coversMainShell?: boolean }) => void;
}

export const useSidebarPageHandoffStore = create<SidebarPageHandoffStore>(
  (set) => ({
    active: false,
    coversMainShell: false,
    setActive: (active, options): void =>
      set({
        active,
        coversMainShell: active && options?.coversMainShell === true,
      }),
  }),
);

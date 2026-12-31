import { create } from 'zustand';
import type { StartupResumeTarget } from '@/lib/startup-resume';

interface StartupResumeState {
  offer: StartupResumeTarget | null;
  setOffer: (offer: StartupResumeTarget) => void;
  clearOffer: () => void;
}

export const useStartupResumeStore = create<StartupResumeState>((set) => ({
  offer: null,
  setOffer: (offer): void => {
    set({ offer });
  },
  clearOffer: (): void => {
    set((state) => (state.offer === null ? state : { offer: null }));
  },
}));

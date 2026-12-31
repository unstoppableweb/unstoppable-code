import { create } from 'zustand';

interface HomeInterruptedSessionsBannerState {
  dismissedSignature: string | null;
  dismiss: (signature: string) => void;
}

export const useHomeInterruptedSessionsBannerStore =
  create<HomeInterruptedSessionsBannerState>((set) => ({
    dismissedSignature: null,
    dismiss: (signature): void => set({ dismissedSignature: signature }),
  }));

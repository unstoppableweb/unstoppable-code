import { create } from 'zustand';
import type {
  AgentProviderType,
  TransientRetryStateEventData,
} from '@canopy/desktop-shared/types';
import {
  chatBannerKey,
  type ChatBannerTarget,
} from '@/stores/aiCreditsBannerStore';

export interface TransientRetryBannerInfo {
  provider: AgentProviderType;
  attempt: number;
  maxAttempts: number;
  nextRetryAt: number | null;
  exhausted: boolean;
}

interface TransientRetryBannerStore {
  stateByChat: Record<string, TransientRetryBannerInfo | undefined>;
  setState: (
    target: ChatBannerTarget,
    info: TransientRetryStateEventData,
  ) => void;
  clearForChat: (target: ChatBannerTarget) => void;
}

export const useTransientRetryBannerStore = create<TransientRetryBannerStore>(
  (set) => ({
    stateByChat: {},
    setState: (target, info): void => {
      const key = chatBannerKey(target);
      set((state) => {
        const next = { ...state.stateByChat };
        if (!info.active) {
          delete next[key];
        } else {
          next[key] = {
            provider: info.provider,
            attempt: info.attempt,
            maxAttempts: info.maxAttempts,
            nextRetryAt: info.nextRetryAt,
            exhausted: info.exhausted,
          };
        }
        return { stateByChat: next };
      });
    },
    clearForChat: (target): void => {
      const key = chatBannerKey(target);
      set((state) => {
        if (!(key in state.stateByChat)) return state;
        const next = { ...state.stateByChat };
        delete next[key];
        return { stateByChat: next };
      });
    },
  }),
);

export function useTransientRetryState(
  target: ChatBannerTarget | null,
): TransientRetryBannerInfo | null {
  return useTransientRetryBannerStore((state) =>
    target ? (state.stateByChat[chatBannerKey(target)] ?? null) : null,
  );
}

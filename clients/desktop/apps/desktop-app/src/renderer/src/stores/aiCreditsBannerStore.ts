import { create } from 'zustand';
import type { AgentProviderType } from '@canopy/desktop-shared/types';

export interface ChatBannerTarget {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export function chatBannerKey(target: ChatBannerTarget): string {
  return `${target.projectId}/${target.worktreeId}/${target.chatId}`;
}

export interface UsageLimitBannerInfo {
  provider: AgentProviderType;
  resetsAt?: number;
  dismissKey: string;
  restoredBySwitch?: true;
  interruptedTurnId?: string;
  detectedAt?: number;
}

type UsageLimitNoticeOrder = Pick<
  UsageLimitBannerInfo,
  'provider' | 'resetsAt' | 'interruptedTurnId' | 'detectedAt'
>;

function namesEarlierInterruption(
  current: UsageLimitNoticeOrder,
  incoming: UsageLimitNoticeOrder,
): boolean {
  return (
    current.interruptedTurnId !== undefined &&
    incoming.interruptedTurnId !== undefined &&
    current.interruptedTurnId !== incoming.interruptedTurnId &&
    typeof current.detectedAt === 'number' &&
    typeof incoming.detectedAt === 'number' &&
    incoming.detectedAt < current.detectedAt
  );
}

export function savedUsageLimitNoticeReplaces(
  current: UsageLimitNoticeOrder | undefined,
  saved: UsageLimitNoticeOrder,
): boolean {
  if (current === undefined) return true;
  if (
    typeof saved.resetsAt !== 'number' &&
    current.provider === saved.provider &&
    typeof current.resetsAt === 'number'
  ) {
    return false;
  }
  if (namesEarlierInterruption(current, saved)) return false;
  return !(
    current.interruptedTurnId !== undefined &&
    current.provider === saved.provider &&
    current.resetsAt === saved.resetsAt &&
    (saved.interruptedTurnId === undefined ||
      saved.interruptedTurnId === current.interruptedTurnId)
  );
}

function usageLimitWindowKey(
  provider: AgentProviderType,
  resetsAt?: number,
): string {
  return `${provider}:${typeof resetsAt === 'number' ? resetsAt : ''}`;
}

function usageLimitDismissKey(
  provider: AgentProviderType,
  resetsAt?: number,
  interruptedTurnId?: string,
): string {
  const windowKey = usageLimitWindowKey(provider, resetsAt);
  return interruptedTurnId === undefined
    ? windowKey
    : `${windowKey}:turn:${interruptedTurnId}`;
}

export interface NoBillingSourceSignal {
  provider: AgentProviderType;
  detectedAt: number;
}

interface AiCreditsBannerStore {
  routingActiveByChat: Record<string, { active: boolean; updatedAt: number }>;
  usageLimitByChat: Record<string, UsageLimitBannerInfo | undefined>;
  noBillingSourceByChat: Record<string, NoBillingSourceSignal | undefined>;
  dismissedUsageLimitKeyByChat: Record<string, string>;
  setRoutingActive: (target: ChatBannerTarget, active: boolean) => void;
  setUsageLimit: (
    target: ChatBannerTarget,
    info: {
      provider: AgentProviderType;
      resetsAt?: number;
      interruptedTurnId?: string;
      detectedAt?: number;
    },
  ) => void;
  restoreUsageLimit: (
    target: ChatBannerTarget,
    info: { provider: AgentProviderType; resetsAt?: number },
  ) => void;
  setNoBillingSource: (
    target: ChatBannerTarget,
    info: { provider: AgentProviderType; detectedAt?: number },
  ) => void;
  dismissUsageLimit: (target: ChatBannerTarget, dismissKey: string) => void;
  clearUsageLimitForChat: (target: ChatBannerTarget) => void;
  clearNoBillingSourceForChat: (target: ChatBannerTarget) => void;
  clearForChat: (target: ChatBannerTarget) => void;
}

export const useAiCreditsBannerStore = create<AiCreditsBannerStore>((set) => ({
  routingActiveByChat: {},
  usageLimitByChat: {},
  noBillingSourceByChat: {},
  dismissedUsageLimitKeyByChat: {},
  setRoutingActive: (target, active): void => {
    const key = chatBannerKey(target);
    set((state) => {
      return {
        routingActiveByChat: {
          ...state.routingActiveByChat,
          [key]: { active, updatedAt: Date.now() },
        },
      };
    });
  },
  setUsageLimit: (target, info): void => {
    const key = chatBannerKey(target);
    const windowKey = usageLimitWindowKey(info.provider, info.resetsAt);
    const dismissKey = usageLimitDismissKey(
      info.provider,
      info.resetsAt,
      info.interruptedTurnId,
    );
    set((state) => {
      const existing = state.usageLimitByChat[key];
      if (
        existing !== undefined &&
        (namesEarlierInterruption(existing, info) ||
          (usageLimitWindowKey(existing.provider, existing.resetsAt) ===
            windowKey &&
            (info.interruptedTurnId === undefined ||
              existing.interruptedTurnId === info.interruptedTurnId)))
      ) {
        return state;
      }
      return {
        usageLimitByChat: {
          ...state.usageLimitByChat,
          [key]: {
            provider: info.provider,
            resetsAt: info.resetsAt,
            dismissKey,
            ...(info.interruptedTurnId !== undefined
              ? { interruptedTurnId: info.interruptedTurnId }
              : {}),
            ...(info.detectedAt !== undefined
              ? { detectedAt: info.detectedAt }
              : {}),
          },
        },
      };
    });
  },
  restoreUsageLimit: (target, info): void => {
    const key = chatBannerKey(target);
    const windowKey = usageLimitWindowKey(info.provider, info.resetsAt);
    set((state) => {
      const existing = state.usageLimitByChat[key];
      const keepExisting =
        (existing !== undefined &&
          usageLimitWindowKey(existing.provider, existing.resetsAt) ===
            windowKey) ||
        (existing?.provider === info.provider &&
          typeof existing.resetsAt === 'number' &&
          (info.resetsAt === undefined || existing.resetsAt > info.resetsAt));
      const nextDismissed = { ...state.dismissedUsageLimitKeyByChat };
      delete nextDismissed[key];
      return {
        usageLimitByChat: keepExisting
          ? state.usageLimitByChat
          : {
              ...state.usageLimitByChat,
              [key]: {
                provider: info.provider,
                resetsAt: info.resetsAt,
                dismissKey: windowKey,
                restoredBySwitch: true,
              },
            },
        dismissedUsageLimitKeyByChat: nextDismissed,
      };
    });
  },
  setNoBillingSource: (target, info): void => {
    const key = chatBannerKey(target);
    set((state) => {
      const existing = state.noBillingSourceByChat[key];
      if (existing?.provider === info.provider) {
        return state;
      }
      return {
        noBillingSourceByChat: {
          ...state.noBillingSourceByChat,
          [key]: {
            provider: info.provider,
            detectedAt: info.detectedAt ?? Date.now(),
          },
        },
      };
    });
  },
  dismissUsageLimit: (target, dismissKey): void => {
    const key = chatBannerKey(target);
    set((state) => {
      if (state.dismissedUsageLimitKeyByChat[key] === dismissKey) {
        return state;
      }
      return {
        dismissedUsageLimitKeyByChat: {
          ...state.dismissedUsageLimitKeyByChat,
          [key]: dismissKey,
        },
      };
    });
  },
  clearUsageLimitForChat: (target): void => {
    const key = chatBannerKey(target);
    set((state) => {
      const nextUsage = { ...state.usageLimitByChat };
      const nextDismissed = { ...state.dismissedUsageLimitKeyByChat };
      delete nextUsage[key];
      delete nextDismissed[key];
      return {
        usageLimitByChat: nextUsage,
        dismissedUsageLimitKeyByChat: nextDismissed,
      };
    });
  },
  clearNoBillingSourceForChat: (target): void => {
    const key = chatBannerKey(target);
    set((state) => {
      if (state.noBillingSourceByChat[key] === undefined) {
        return state;
      }
      const next = { ...state.noBillingSourceByChat };
      delete next[key];
      return { noBillingSourceByChat: next };
    });
  },
  clearForChat: (target): void => {
    const key = chatBannerKey(target);
    set((state) => {
      const nextRouting = { ...state.routingActiveByChat };
      const nextUsage = { ...state.usageLimitByChat };
      const nextNoBillingSource = { ...state.noBillingSourceByChat };
      const nextDismissed = { ...state.dismissedUsageLimitKeyByChat };
      delete nextRouting[key];
      delete nextUsage[key];
      delete nextNoBillingSource[key];
      delete nextDismissed[key];
      return {
        routingActiveByChat: nextRouting,
        usageLimitByChat: nextUsage,
        noBillingSourceByChat: nextNoBillingSource,
        dismissedUsageLimitKeyByChat: nextDismissed,
      };
    });
  },
}));

export function useAiCreditsRoutingActive(
  target: ChatBannerTarget | null,
): boolean {
  return useAiCreditsBannerStore((state) =>
    target
      ? (state.routingActiveByChat[chatBannerKey(target)]?.active ?? false)
      : false,
  );
}

export function selectVisibleUsageLimitBanner(
  state: Pick<
    AiCreditsBannerStore,
    'usageLimitByChat' | 'dismissedUsageLimitKeyByChat'
  >,
  target: ChatBannerTarget | null,
): UsageLimitBannerInfo | null {
  if (!target) return null;
  const key = chatBannerKey(target);
  const info = state.usageLimitByChat[key];
  if (!info) return null;
  if (state.dismissedUsageLimitKeyByChat[key] === info.dismissKey) {
    return null;
  }
  return info;
}

export function useNoBillingSourceSignal(
  target: ChatBannerTarget | null,
): NoBillingSourceSignal | null {
  return useAiCreditsBannerStore((state) =>
    target
      ? (state.noBillingSourceByChat[chatBannerKey(target)] ?? null)
      : null,
  );
}

export function useVisibleUsageLimitBanner(
  target: ChatBannerTarget | null,
): UsageLimitBannerInfo | null {
  return useAiCreditsBannerStore((state) =>
    selectVisibleUsageLimitBanner(state, target),
  );
}

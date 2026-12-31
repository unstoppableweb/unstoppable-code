import { create } from 'zustand';
import { isRootUserTurnBoundary } from '@canopy/agent-transcript/lib/turn-boundary';
import type { GatewayTurnFailure } from '@canopy/protocol/llm-gateway';
import type { ChatMessage } from './chat/types';
import {
  chatBannerKey,
  type ChatBannerTarget,
} from '@/stores/aiCreditsBannerStore';

export type DesktopGatewayTurnFailure = GatewayTurnFailure & {
  readonly syntheticErrorUuid?: string;
};

/**
 * Target-keyed gateway turn failures (CAN-9268). Main emits
 * `canopy_gateway_turn_failed` once for a failed, gateway-routed root Claude
 * turn; the central chat-event subscription feeds it here, keyed like the
 * transient-retry banner, so the composer of that chat, and only that chat,
 * shows the notice. Nothing is persisted: a restart drops the notice and the
 * transcript keeps the failed turn.
 */
interface GatewayTurnFailureStore {
  /** The latest failure per chat. */
  failureByChat: Record<string, DesktopGatewayTurnFailure | undefined>;
  /** The turn a person dismissed per chat, so a replayed event stays hidden. */
  dismissedTurnByChat: Record<string, string | undefined>;
  retryingByChat: Record<string, true | undefined>;
  setFailure: (
    target: ChatBannerTarget,
    failure: DesktopGatewayTurnFailure,
    currentTurnId: string | undefined,
  ) => void;
  /** A new turn started in the chat: the earlier failure no longer applies. */
  clearForChat: (target: ChatBannerTarget, newTurnId: string) => void;
  dismiss: (target: ChatBannerTarget, turnUserMessageId: string) => void;
  claimRetry: (target: ChatBannerTarget, turnUserMessageId: string) => boolean;
  finishRetry: (target: ChatBannerTarget) => void;
}

export const useGatewayTurnFailureStore = create<GatewayTurnFailureStore>(
  (set, get) => ({
    failureByChat: {},
    dismissedTurnByChat: {},
    retryingByChat: {},
    setFailure: (target, failure, currentTurnId): void => {
      if (failure.turnUserMessageId !== currentTurnId) return;
      const key = chatBannerKey(target);
      set((state) => {
        if (
          state.dismissedTurnByChat[key] === currentTurnId ||
          state.failureByChat[key]?.turnUserMessageId === currentTurnId
        ) {
          return state;
        }
        return { failureByChat: { ...state.failureByChat, [key]: failure } };
      });
    },
    clearForChat: (target, newTurnId): void => {
      const key = chatBannerKey(target);
      set((state) => {
        const failure = state.failureByChat[key];
        if (!failure || failure.turnUserMessageId === newTurnId) return state;
        const next = { ...state.failureByChat };
        delete next[key];
        return { failureByChat: next };
      });
    },
    dismiss: (target, turnUserMessageId): void => {
      const key = chatBannerKey(target);
      set((state) => {
        const next = { ...state.failureByChat };
        if (next[key]?.turnUserMessageId === turnUserMessageId) {
          delete next[key];
        }
        return {
          failureByChat: next,
          dismissedTurnByChat: {
            ...state.dismissedTurnByChat,
            [key]: turnUserMessageId,
          },
        };
      });
    },
    claimRetry: (target, turnUserMessageId): boolean => {
      const key = chatBannerKey(target);
      const state = get();
      if (
        state.retryingByChat[key] ||
        state.failureByChat[key]?.turnUserMessageId !== turnUserMessageId
      )
        return false;
      set({ retryingByChat: { ...state.retryingByChat, [key]: true } });
      return true;
    },
    finishRetry: (target): void => {
      const key = chatBannerKey(target);
      set((state) => {
        const next = { ...state.retryingByChat };
        delete next[key];
        return { retryingByChat: next };
      });
    },
  }),
);

export function latestGatewayTurnId(
  messages: readonly ChatMessage[] | undefined,
): string | undefined {
  if (messages === undefined) return undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message !== undefined && isRootUserTurnBoundary(message)) {
      return message.id;
    }
  }
  return undefined;
}

/** Reactive selector: the chat's latest gateway turn failure, or null. */
export function useGatewayTurnFailure(
  target: ChatBannerTarget | null,
): DesktopGatewayTurnFailure | null {
  return useGatewayTurnFailureStore((state) =>
    target ? (state.failureByChat[chatBannerKey(target)] ?? null) : null,
  );
}

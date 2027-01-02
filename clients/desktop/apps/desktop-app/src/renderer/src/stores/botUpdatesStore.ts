import { create } from 'zustand';
import type { BotSharedUpdateState } from '@canopy/protocol/canopy-core';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  checkSharedBotUpdates,
  dismissSharedBotUpdate,
} from '@/lib/bots/shared-bot-updates';

interface BotUpdatesState {
  readonly updates: Readonly<Record<string, BotSharedUpdateState>>;
  readonly goneDismissed: Readonly<Record<string, true>>;
  checkAllOnce: () => void;
  check: (botId: string) => Promise<void>;
  dismiss: (botId: string, contentHash: string) => void;
  dismissGone: (botId: string) => void;
}

let checkedAll = false;
let listening = false;

export const useBotUpdatesStore = create<BotUpdatesState>((set, get) => {
  const merge = (
    updates: Readonly<Record<string, BotSharedUpdateState>>,
  ): void =>
    set((state) => {
      const goneDismissed = Object.fromEntries(
        Object.entries(state.goneDismissed).filter(
          ([botId]) =>
            updates[botId] === undefined ||
            updates[botId].status === 'source-gone',
        ),
      );
      return { updates: { ...state.updates, ...updates }, goneDismissed };
    });
  const checkAll = (): void => {
    checkSharedBotUpdates()
      .then((response) => merge(response.updates))
      .catch((error: unknown) => {
        checkedAll = false;
        reportClientAppError(error);
      });
  };
  const listen = (): void => {
    if (listening) return;
    listening = true;
    window.api?.bots?.onChanged(() => {
      if (checkedAll) checkAll();
      else
        for (const botId of Object.keys(get().updates)) void get().check(botId);
    });
  };
  return {
    updates: {},
    goneDismissed: {},
    checkAllOnce: (): void => {
      if (checkedAll) return;
      checkedAll = true;
      listen();
      checkAll();
    },
    check: async (botId): Promise<void> => {
      listen();
      try {
        const response = await checkSharedBotUpdates(botId);
        merge({ [botId]: response.updates[botId] ?? { status: 'none' } });
      } catch (error) {
        reportClientAppError(error);
      }
    },
    dismiss: (botId, contentHash): void => {
      dismissSharedBotUpdate(botId, contentHash)
        .then((dismissed) => {
          if (dismissed) merge({ [botId]: { status: 'none' } });
          else void get().check(botId);
        })
        .catch((error: unknown) => {
          reportClientAppError(error);
        });
    },
    dismissGone: (botId): void =>
      set((state) => ({
        goneDismissed: { ...state.goneDismissed, [botId]: true },
      })),
  };
});

export function useBotUpdateHash(botId: string): string | null {
  return useBotUpdatesStore((state) => {
    const update = state.updates[botId];
    return update?.status === 'available' ? update.latestContentHash : null;
  });
}

export function useBotUpdatesStopped(botId: string): boolean {
  return useBotUpdatesStore(
    (state) =>
      state.updates[botId]?.status === 'source-gone' &&
      state.goneDismissed[botId] !== true,
  );
}

import { create } from 'zustand';
import type { BotSharedUpdateState } from '@canopy/protocol/canopy-core';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  checkSharedBotUpdates,
  dismissSharedBotUpdate,
} from '@/lib/bots/shared-bot-updates';

/**
 * Which of this computer's shared Bot copies have a newer version
 * (CAN-9529), for the Bots sidebar dot and the Bot page's notice. Main
 * checks the share (`core.bots.sharedUpdates.check`); this window asks once for
 * every copy when the Bots sidebar first shows, and again when a Bot opens.
 * When a copy's state changes in main (a check or a Not now in another
 * window), `bots:changed` has this window check the copies it shows again.
 */
interface BotUpdatesState {
  readonly updates: Readonly<Record<string, BotSharedUpdateState>>;
  /** Every copy, once per window. */
  checkAllOnce: () => void;
  check: (botId: string) => Promise<void>;
  /** Not now: hides the notice once main saved it, until the next version. */
  dismiss: (botId: string, contentHash: string) => void;
}

let checkedAll = false;
let listening = false;

export const useBotUpdatesStore = create<BotUpdatesState>((set, get) => {
  const merge = (
    updates: Readonly<Record<string, BotSharedUpdateState>>,
  ): void => set((state) => ({ updates: { ...state.updates, ...updates } }));
  const checkAll = (): void => {
    checkSharedBotUpdates()
      .then((response) => merge(response.updates))
      .catch((error: unknown) => {
        // Not checked: the next notice or Bots section show tries again.
        checkedAll = false;
        reportClientAppError(error);
      });
  };
  const listen = (): void => {
    if (listening) return;
    listening = true;
    // Every copy once the sidebar has asked for them all, so a copy added
    // this session gets its dot too; main answers from its cache.
    window.api?.bots?.onChanged(() => {
      if (checkedAll) checkAll();
      else
        for (const botId of Object.keys(get().updates)) void get().check(botId);
    });
  };
  return {
    updates: {},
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
          // Hidden only once main saved it. Refused (an Update is
          // unfinished, a newer version, or the copy changed): show what is.
          if (dismissed) merge({ [botId]: { status: 'none' } });
          else void get().check(botId);
        })
        .catch((error: unknown) => {
          reportClientAppError(error);
        });
    },
  };
});

/** The newer version's hash when a Bot has one, else null. */
export function useBotUpdateHash(botId: string): string | null {
  return useBotUpdatesStore((state) => {
    const update = state.updates[botId];
    return update?.status === 'available' ? update.latestContentHash : null;
  });
}

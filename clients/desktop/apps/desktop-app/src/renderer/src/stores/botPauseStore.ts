import { create } from 'zustand';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { PausedBotView } from '@canopy/desktop-shared/lib/bot-proposals';

interface BotPauseState {
  readonly paused: ReadonlyMap<string, PausedBotView>;
  load: () => void;
  setPaused: (botId: string, paused: boolean) => Promise<void>;
}

const NONE: ReadonlyMap<string, PausedBotView> = new Map();

function byBot(
  paused: readonly PausedBotView[],
): ReadonlyMap<string, PausedBotView> {
  return paused.length === 0
    ? NONE
    : new Map(paused.map((bot) => [bot.botId, bot]));
}

let listening = false;

export const useBotPauseStore = create<BotPauseState>((set) => {
  const read = (): void => {
    const bots = window.api?.bots;
    if (bots === undefined) return;
    bots
      .loadPausedBots()
      .then((view) => set({ paused: byBot(view.paused) }))
      .catch((error: unknown) => reportClientAppError(error));
  };
  return {
    paused: NONE,
    load: (): void => {
      if (listening) return;
      listening = true;
      window.api?.bots?.onChanged(read);
      read();
    },
    setPaused: async (botId, paused): Promise<void> => {
      const bots = window.api?.bots;
      if (bots === undefined) throw new Error("Bots aren't available.");
      try {
        const saved = await bots.saveSettings({
          botId,
          kind: paused ? 'pause' : 'resume',
        });
        if (saved.kind === 'paused') set({ paused: byBot(saved.paused) });
      } catch (error) {
        read();
        throw error;
      }
    },
  };
});

import { create } from 'zustand';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { PausedBotView } from '@canopy/desktop-shared/lib/bot-proposals';

/**
 * CAN-10682: the Bots paused with Hide and pause, as main records them, for
 * the sidebar's Paused mark and Bot settings' Resume. Read when first used
 * and again on `bots:changed` (main sends it after every pause or resume),
 * and replaced by each pause or resume's own answer.
 */
interface BotPauseState {
  /** Paused Bots by ID; `complete` is false while a pause hasn't finished. */
  readonly paused: ReadonlyMap<string, PausedBotView>;
  /** Reads the paused Bots once per window, then on every `bots:changed`. */
  load: () => void;
  /** Pauses or resumes; rejects when main couldn't. */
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
        // The outcome may be unknown: read what main has.
        read();
        throw error;
      }
    },
  };
});

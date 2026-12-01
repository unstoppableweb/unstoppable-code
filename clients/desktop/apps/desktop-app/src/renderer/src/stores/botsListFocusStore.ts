import { create } from 'zustand';

interface BotsListFocusState {
  /** The Bot the Bots list scrolls to and marks; `null` for none. */
  readonly focusBotId: string | null;
  readonly focus: (botId: string | null) => void;
  /**
   * A Bot whose Archive was chosen in its sidebar row menu (BOTS-56): the
   * list asks for the confirmation once it shows; `null` for none.
   */
  readonly archiveBotId: string | null;
  readonly requestArchive: (botId: string | null) => void;
}

/**
 * Which Bot the Bots list should focus when it opens (BOTS-08). A custom
 * Bot's sidebar row sets it before opening the list, so the row never dead
 * ends while custom Bots have no workspace of their own (BOTS-04).
 */
export const useBotsListFocusStore = create<BotsListFocusState>((set) => ({
  focusBotId: null,
  focus: (botId): void => set({ focusBotId: botId }),
  archiveBotId: null,
  requestArchive: (botId): void => set({ archiveBotId: botId }),
}));

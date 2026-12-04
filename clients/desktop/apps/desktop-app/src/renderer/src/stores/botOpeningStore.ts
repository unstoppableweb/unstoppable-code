import { create } from 'zustand';
import type { AppAdvisorWindowState } from '@canopy/desktop-shared/types';

/**
 * The longest a Bot shows as opening when its page never reports ready
 * (CAN-8917). The first open starts the Bot renderer's page, which takes a
 * few seconds in a packaged build and can take tens of seconds in a dev
 * build on a busy machine, so the bound sits well past that. It only keeps a
 * row from staying stuck: the chat still shows whenever its page comes up,
 * and a click after the bound opens the Bot again.
 */
export const BOT_OPENING_SAFETY_TIMEOUT_MS = 60_000;

interface BotOpeningState {
  /** The Bot whose chat is opening, shown as loading; null when none is. */
  readonly openingBotId: string | null;
}

/** The Bot shown as opening, for the sidebar rows and the Bot page. */
export const useBotOpeningStore = create<BotOpeningState>(() => ({
  openingBotId: null,
}));

/** One open request's end: its result, or its failure. */
export interface BotOpening {
  /** The open request resolved with this window state. */
  readonly settled: (state: AppAdvisorWindowState) => void;
  /** The open request failed; its error shows as before. */
  readonly failed: () => void;
}

/** An open that nothing shows as loading. */
export const UNTRACKED_BOT_OPENING: BotOpening = {
  settled: () => undefined,
  failed: () => undefined,
};

interface CurrentOpening {
  readonly botId: string;
  readonly token: number;
  /** The open request resolved, so the page is placed and showing. */
  settled: boolean;
  readonly timer: ReturnType<typeof setTimeout>;
}

let current: CurrentOpening | null = null;
let nextToken = 0;
// Main reports whether the Bot renderer's page is up with every window
// state. Until the first report, an open shows as loading: the page has not
// been created in this run.
let viewReady = false;

function readsReady(state: AppAdvisorWindowState): boolean {
  return state.rendererReady !== false;
}

function endOpening(): void {
  if (current !== null) clearTimeout(current.timer);
  current = null;
  if (useBotOpeningStore.getState().openingBotId !== null) {
    useBotOpeningStore.setState({ openingBotId: null });
  }
}

function endOpeningIf(token: number): void {
  if (current?.token === token) endOpening();
}

/**
 * Starts opening a Bot from its sidebar row. Returns null when that Bot is
 * already opening: the click is ignored, so it neither queues nor repeats
 * the open. Opening another Bot moves the loading state to it, even when the
 * page is already up: the earlier open is still placing its Bot, and main
 * shows only the latest one. When the Bot's page is up and no open is in
 * flight, nothing shows as loading, so an open of a loaded Bot stays instant.
 */
export function beginBotOpening(botId: string): BotOpening | null {
  if (current?.botId === botId) return null;
  const replacesOpening = current !== null;
  endOpening();
  if (viewReady && !replacesOpening) return UNTRACKED_BOT_OPENING;
  nextToken += 1;
  const token = nextToken;
  current = {
    botId,
    token,
    settled: false,
    timer: setTimeout(() => endOpeningIf(token), BOT_OPENING_SAFETY_TIMEOUT_MS),
  };
  useBotOpeningStore.setState({ openingBotId: botId });
  return {
    settled: (state): void => {
      if (current?.token !== token) return;
      // The request placed its Bot on a page that is up, or the window
      // closed or the person left the page before it came up.
      if (readsReady(state) || !state.open) {
        endOpening();
        return;
      }
      current.settled = true;
    },
    failed: (): void => endOpeningIf(token),
  };
}

/**
 * Applies a window state from main. An opening ends once its own open request
 * resolved and the page is up, or when the window hides or closes after the
 * request placed it. Before the request resolves, its Bot may not be selected
 * yet (a custom Bot's first open readies the Bot first), so neither the page
 * coming up nor a hidden window ends it then.
 */
export function applyBotOpeningWindowState(state: AppAdvisorWindowState): void {
  viewReady = readsReady(state);
  if (current === null || !current.settled) return;
  if (viewReady || !state.open) endOpening();
}

/** Test seam: forgets the opening and the last reported page state. */
export function resetBotOpeningForTests(): void {
  endOpening();
  viewReady = false;
  nextToken = 0;
}

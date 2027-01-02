import { create } from 'zustand';
import type { AppAdvisorWindowState } from '@canopy/desktop-shared/types';

export const BOT_OPENING_SAFETY_TIMEOUT_MS = 60_000;

interface BotOpeningState {
  readonly openingBotId: string | null;
}

export const useBotOpeningStore = create<BotOpeningState>(() => ({
  openingBotId: null,
}));

export interface BotOpening {
  readonly settled: (state: AppAdvisorWindowState) => void;
  readonly failed: () => void;
}

export const UNTRACKED_BOT_OPENING: BotOpening = {
  settled: () => undefined,
  failed: () => undefined,
};

interface CurrentOpening {
  readonly botId: string;
  readonly token: number;
  settled: boolean;
  readonly timer: ReturnType<typeof setTimeout>;
}

let current: CurrentOpening | null = null;
let nextToken = 0;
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
      if (readsReady(state) || !state.open) {
        endOpening();
        return;
      }
      current.settled = true;
    },
    failed: (): void => endOpeningIf(token),
  };
}

export function applyBotOpeningWindowState(state: AppAdvisorWindowState): void {
  viewReady = readsReady(state);
  if (current === null || !current.settled) return;
  if (viewReady || !state.open) endOpening();
}

export function resetBotOpeningForTests(): void {
  endOpening();
  viewReady = false;
  nextToken = 0;
}

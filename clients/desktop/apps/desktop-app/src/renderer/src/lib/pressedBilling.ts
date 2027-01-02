import {
  chatTurnBillingChoice,
  type CoreChatTurnBillingSource,
  type CoreChatTurnComposerBilling,
} from '@canopy/protocol/canopy-core';

export const HOME_BILLING_KEY = 'home';

interface Shown {
  readonly source: CoreChatTurnBillingSource;
}

const shownByChat = new Map<string, Shown>();

export interface PressedBillingTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

const keyOf = (
  target: PressedBillingTarget | typeof HOME_BILLING_KEY,
): string =>
  target === HOME_BILLING_KEY
    ? target
    : JSON.stringify([target.projectId, target.worktreeId, target.chatId]);

export function showBillingSource(
  target: PressedBillingTarget | typeof HOME_BILLING_KEY,
  source: CoreChatTurnBillingSource,
): () => void {
  const key = keyOf(target);
  const shown: Shown = { source };
  shownByChat.set(key, shown);
  return () => {
    if (shownByChat.get(key) === shown) shownByChat.delete(key);
  };
}

export function shownBillingSource(
  target: PressedBillingTarget | typeof HOME_BILLING_KEY,
): CoreChatTurnBillingSource {
  return shownByChat.get(keyOf(target))?.source ?? 'pending';
}

export function pressBilling(
  tab: Parameters<typeof chatTurnBillingChoice>[0],
  displayed: CoreChatTurnBillingSource,
  now = Date.now(),
): CoreChatTurnComposerBilling | undefined {
  const choice = chatTurnBillingChoice(tab, now);
  return choice && { from: 'composer', displayed, choice };
}

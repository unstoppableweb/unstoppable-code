import { create } from 'zustand';

/**
 * The AI gateway setup open in the agents step: what its Save would run
 * while a connected gateway has models chosen, so Next saves the draft
 * instead of leaving it behind. Its Save button can sit below the card's
 * fold, under the model list.
 *
 * `configured` is the gateway row's own answer: a gateway is set up for this
 * account with its key on this computer (or the key still being read). The
 * account step's Next then waits for the model catalog to list the gateway
 * before it decides the bot steps, rather than reading it as nothing
 * connected.
 */
export const useOnboardingGatewayDraftStore = create<{
  readonly save: (() => Promise<boolean>) | null;
  readonly configured: boolean;
}>(() => ({ save: null, configured: false }));

export function setOnboardingGatewayDraft(
  save: (() => Promise<boolean>) | null,
): void {
  useOnboardingGatewayDraftStore.setState({ save });
}

export function setOnboardingGatewayConfigured(configured: boolean): void {
  useOnboardingGatewayDraftStore.setState({ configured });
}

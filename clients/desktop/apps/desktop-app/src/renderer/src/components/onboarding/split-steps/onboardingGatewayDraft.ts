import { create } from 'zustand';

/**
 * The AI gateway setup open in the agents step: what its Save would run
 * while a connected gateway has models chosen, so Next saves the draft
 * instead of leaving it behind. Its Save button can sit below the card's
 * fold, under the model list.
 */
export const useOnboardingGatewayDraftStore = create<{
  readonly save: (() => Promise<boolean>) | null;
}>(() => ({ save: null }));

export function setOnboardingGatewayDraft(
  save: (() => Promise<boolean>) | null,
): void {
  useOnboardingGatewayDraftStore.setState({ save });
}

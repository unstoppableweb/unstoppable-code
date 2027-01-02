import { create } from 'zustand';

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

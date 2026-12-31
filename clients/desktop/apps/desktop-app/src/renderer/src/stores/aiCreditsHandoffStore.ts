import {
  createCreditsCoverageProbe,
  createCreditsPurchaseStore,
  selectCreditsHandoff,
  type CreditsAccountIdentity,
  type CreditsHandoffRecord,
  type CreditsPurchaseState,
} from '@canopy/app-state/billing/credits';
import type {
  AiCreditsScopeRequest,
  NativeAiCreditsAvailability,
} from '@canopy/desktop-shared/types';
import { desktopCreditsAccountIdentityReader } from '@/lib/aiCreditsAccountIdentity';
import type { AiCreditsArrivalOrigin } from '@/lib/aiCreditsArrivalConfirmation';
import {
  openBillingPage,
  type OpenBillingPageOptions,
} from '@/lib/openBillingPage';

export type AiCreditsHandoffRecord =
  CreditsHandoffRecord<AiCreditsArrivalOrigin>;

export interface AiCreditsHandoffOpenRequest {
  readonly availability: NativeAiCreditsAvailability | null;
  readonly scope: AiCreditsScopeRequest | undefined;
  readonly options: OpenBillingPageOptions;
}

export const aiCreditsPurchaseStore = createCreditsPurchaseStore<
  AiCreditsArrivalOrigin,
  AiCreditsHandoffOpenRequest
>({
  accountIdentityReader: desktopCreditsAccountIdentityReader,
  openHandoff: (request) =>
    openBillingPage(request.availability, request.scope, request.options),
});

export const aiCreditsCoverageProbe =
  createCreditsCoverageProbe<NativeAiCreditsAvailability>();

export const useAiCreditsHandoffStore = aiCreditsPurchaseStore.useStore;

export function selectAiCreditsHandoff(
  state: CreditsPurchaseState<AiCreditsArrivalOrigin>,
  walletKey: string | null,
): AiCreditsHandoffRecord | null {
  return selectCreditsHandoff(state, walletKey);
}

export function hasAiCreditsHandoffs(): boolean {
  return aiCreditsPurchaseStore.hasHandoffs();
}

export function endAiCreditsHandoff(
  walletKey: string,
  id: string,
  accountGeneration: number,
): void {
  aiCreditsPurchaseStore.end(walletKey, id, accountGeneration);
}

export function suspendAiCreditsHandoffAccount(): void {
  aiCreditsPurchaseStore.suspendAccount();
}

export type AiCreditsHandoffAccountIdentity = CreditsAccountIdentity;

export function reconcileAiCreditsHandoffAccount(
  identity: AiCreditsHandoffAccountIdentity,
): void {
  aiCreditsPurchaseStore.reconcileAccount(identity);
}

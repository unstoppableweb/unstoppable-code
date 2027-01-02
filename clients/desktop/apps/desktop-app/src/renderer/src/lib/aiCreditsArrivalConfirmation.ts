import {
  createCreditsArrivalStore,
  selectCreditsArrivalEvidence,
  selectCreditsArrivalForChat,
  selectRoutedCreditsArrivalForChat,
  type CreditsArrival,
  type CreditsArrivalBalanceRead,
  type CreditsArrivalBalanceReader,
  type CreditsArrivalEvidence,
  type CreditsArrivalHandoff,
  type CreditsArrivalState,
} from '@canopy/app-state/billing/credits';
import type { AiCreditsScopeRequest } from '@canopy/desktop-shared/types';
import { desktopCreditsAccountIdentityReader } from '@/lib/aiCreditsAccountIdentity';
import {
  aiCreditsConfirmationBalanceLoader,
  personalBalanceReading,
  readAiCreditsConfirmationBalance,
  type AiCreditsConfirmationBalanceRead,
} from '@/lib/aiCreditsConfirmationBalance';
import type { ChatBannerTarget } from '@/stores/aiCreditsBannerStore';

export type AiCreditsArrivalOrigin =
  | 'usage-limit'
  | 'no-billing-source'
  | 'model-picker';

export type AiCreditsArrival = CreditsArrival<AiCreditsArrivalOrigin>;
export type AiCreditsArrivalEvidence = CreditsArrivalEvidence;
export type AiCreditsArrivalHandoff = CreditsArrivalHandoff;
type AiCreditsArrivalState = CreditsArrivalState<AiCreditsArrivalOrigin>;

function arrivalBalanceRead(
  read: AiCreditsConfirmationBalanceRead,
): CreditsArrivalBalanceRead {
  return {
    outcome: read.outcome,
    reading: personalBalanceReading(read.response),
  };
}

function desktopArrivalBalanceReader(): CreditsArrivalBalanceReader | null {
  const load = aiCreditsConfirmationBalanceLoader();
  if (load === null) return null;
  return (scope): Promise<CreditsArrivalBalanceRead> =>
    readAiCreditsConfirmationBalance(load, scope).then(arrivalBalanceRead);
}

const arrivalStore = createCreditsArrivalStore<AiCreditsArrivalOrigin>({
  accountIdentityReader: desktopCreditsAccountIdentityReader,
  balanceReader: desktopArrivalBalanceReader,
});

export const useAiCreditsArrivalStore = arrivalStore.useStore;

export function beginAiCreditsArrivalHandoff(
  scope: AiCreditsScopeRequest | undefined,
  origin: AiCreditsArrivalOrigin,
  purchaseScopeKey?: string,
): AiCreditsArrivalHandoff | null {
  return arrivalStore.beginHandoff(scope, origin, purchaseScopeKey);
}

export function clearAiCreditsArrival(handoffId: string): void {
  arrivalStore.clear(handoffId);
}

export function markAiCreditsArrivalRouted(handoffId: string): void {
  arrivalStore.markRouted(handoffId);
}

export function clearAiCreditsArrivalForChat(target: ChatBannerTarget): void {
  arrivalStore.clearForChat(target);
}

export function suspendAiCreditsArrivalAccount(): void {
  arrivalStore.suspendAccount();
}

export function reconcileAiCreditsArrivalAccount(
  accountKey: string | null,
): void {
  arrivalStore.reconcileAccount(accountKey);
}

export function hasAiCreditsArrivalSession(): boolean {
  return arrivalStore.hasSession();
}

export function selectAiCreditsArrivalForChat(
  state: AiCreditsArrivalState,
  target: ChatBannerTarget | null,
  origin: AiCreditsArrivalOrigin | readonly AiCreditsArrivalOrigin[],
): AiCreditsArrival | null {
  return selectCreditsArrivalForChat(state, target, origin);
}

export function selectRoutedAiCreditsArrivalForChat(
  state: AiCreditsArrivalState,
  target: ChatBannerTarget | null,
): AiCreditsArrival | null {
  return selectRoutedCreditsArrivalForChat(state, target);
}

export function selectAiCreditsArrivalEvidence(
  state: AiCreditsArrivalState,
  handoffId: string | undefined,
): AiCreditsArrivalEvidence | null {
  return selectCreditsArrivalEvidence(state, handoffId);
}

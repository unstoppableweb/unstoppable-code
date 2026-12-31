import type { CreditsBalanceReading } from '@canopy/app-state/billing/credits';
import { resolveAiCreditsFundingSource } from '@canopy/desktop-shared/lib/ai-credits-funding';
import type {
  AiCreditsScopeRequest,
  CanopyCloudAiCreditsState,
} from '@canopy/desktop-shared/types';

export type AiCreditsConfirmationBalanceOutcome =
  | 'usable'
  | 'definitive'
  | 'retry';

export interface AiCreditsConfirmationBalanceRead {
  readonly outcome: AiCreditsConfirmationBalanceOutcome;
  readonly credits: number | null;
  readonly response: CanopyCloudAiCreditsState | null;
}

export type AiCreditsConfirmationBalanceLoader = (
  scope: AiCreditsScopeRequest,
) => Promise<CanopyCloudAiCreditsState>;

export function aiCreditsConfirmationBalanceLoader(): AiCreditsConfirmationBalanceLoader | null {
  const load = window.api?.loadCanopyCloudAiCredits;
  return typeof load === 'function' ? load : null;
}

export function classifyAiCreditsConfirmationBalance(
  response: CanopyCloudAiCreditsState,
): AiCreditsConfirmationBalanceRead {
  const retry = { outcome: 'retry', credits: null, response } as const;
  if (!response.connected || response.noUdAccount) return retry;
  if (response.error !== null || response.balance === null) return retry;
  if (
    response.balance.orgPool ||
    response.balance.orgFundingAvailable === true
  ) {
    return { outcome: 'definitive', credits: null, response };
  }
  const funding = resolveAiCreditsFundingSource(response);
  if (funding.kind !== 'personal' || !Number.isFinite(funding.credits)) {
    return retry;
  }
  return { outcome: 'usable', credits: funding.credits, response };
}

export async function readAiCreditsConfirmationBalance(
  load: AiCreditsConfirmationBalanceLoader,
  scope: AiCreditsScopeRequest,
): Promise<AiCreditsConfirmationBalanceRead> {
  try {
    return classifyAiCreditsConfirmationBalance(await load(scope));
  } catch {
    return { outcome: 'retry', credits: null, response: null };
  }
}

export type PersonalBalanceReading = CreditsBalanceReading;

export function personalBalanceReading(
  response: CanopyCloudAiCreditsState | null,
): PersonalBalanceReading | null {
  if (response === null) return null;
  if (!response.connected || response.noUdAccount || response.error !== null)
    return null;
  const { balance } = response;
  if (balance === null) return null;
  if (
    (balance.orgPool ?? null) !== null ||
    balance.orgFundingAvailable === true
  )
    return null;
  if (typeof balance.credits !== 'number' || !Number.isFinite(balance.credits))
    return null;
  return {
    credits: balance.credits,
    source: balance.source,
    email: balance.email,
  };
}

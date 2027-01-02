import { formatCredits } from '../lib/billing-format';
import { MODEL_LIBRARY_UNLOCK_COPY } from './creditsPromptCopy';

export const AI_CREDITS_ARRIVAL_COPY = {
  available: 'AI Credits are available for this chat.',
  added: (credits: string): string => `${credits} AI Credits added.`,
  balance: (credits: string): string => `Balance: ${credits} credits.`,
  dismiss: 'Dismiss AI Credits notice',
} as const;

export interface AiCreditsArrivalEvidence {
  readonly addedCredits?: number | null;
  readonly balanceCredits?: number | null;
}

function displayablePositive(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const rounded = Math.round(value * 100) / 100;
  if (rounded <= 0 || formatCredits(rounded) === '0') return null;
  return rounded;
}

export function aiCreditsArrivalTitle({
  addedCredits,
  balanceCredits,
}: AiCreditsArrivalEvidence): string {
  const added = displayablePositive(addedCredits);
  const balance = displayablePositive(balanceCredits);
  if (added !== null) {
    const addedLabel = formatCredits(added);
    const lead = AI_CREDITS_ARRIVAL_COPY.added(addedLabel);
    if (balance === null) return lead;
    const balanceLabel = formatCredits(balance);
    return balanceLabel === addedLabel
      ? lead
      : `${lead} ${AI_CREDITS_ARRIVAL_COPY.balance(balanceLabel)}`;
  }
  if (balance !== null)
    return MODEL_LIBRARY_UNLOCK_COPY.confirmedCredits(balance);
  return AI_CREDITS_ARRIVAL_COPY.available;
}

import type Stripe from 'stripe';
/** A partial reinstatement can accompany a lost dispute after a refund.
 * Only a final win or complete principal reversal restores qualification;
 * fees are deliberately excluded from the proof. */
export function hasFullDisputeReinstatement(dispute: Stripe.Dispute): boolean {
  if (dispute.status === 'won') return true;
  if (dispute.status !== 'lost' || !Array.isArray(dispute.balance_transactions))
    return false;
  const movements = dispute.balance_transactions.filter(
    (entry) =>
      entry.reporting_category === 'dispute' ||
      entry.reporting_category === 'dispute_reversal',
  );
  if (
    !movements.length ||
    movements.some(
      (entry) =>
        entry.currency !== dispute.currency ||
        !Number.isSafeInteger(entry.amount),
    )
  )
    return false;
  return (
    movements.some((entry) => entry.amount < 0) &&
    movements.some(
      (entry) =>
        entry.reporting_category === 'dispute_reversal' && entry.amount > 0,
    ) &&
    movements.reduce((total, entry) => total + entry.amount, 0) >= 0
  );
}

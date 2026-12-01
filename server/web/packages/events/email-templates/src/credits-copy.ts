/**
 * Credits purchase copy for worker-rendered emails.
 *
 * The worker imports only `@canopy/email-events`, so it cannot use the
 * `AI_CREDITS_PURCHASE_LABEL` constant in `@canopy/ui-shared`. This mirrors it:
 * a purchase action says "Buy credits" and never takes the product term
 * "AI Credits", which stays on billing and balance text
 * (docs/ux-writing/labels.md#ai-credits-purchases).
 */
export const CREDITS_PURCHASE_LABEL = 'Buy credits';

// ---------------------------------------------------------------------------
// Thin re-export shim.
//
// The card-display formatters now live in `@canopy/ui-shared/lib` so the shared
// responsive billing tables can own their formatting. This shim keeps the many
// existing `@/lib/billing/card-display` importers (PlanCard, PaymentMethodCard,
// the billing sections) working without churn.
// ---------------------------------------------------------------------------

export {
  formatCardBrand,
  formatExpiry,
  formatCardLabel,
} from '@canopy/ui-shared/lib';

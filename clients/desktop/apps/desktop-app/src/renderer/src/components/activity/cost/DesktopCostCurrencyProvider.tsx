import { useMemo, type JSX, type ReactNode } from 'react';
import { AI_CREDIT_USD_PER_CREDIT } from '@canopy/protocol/billing';
import {
  CostCurrencyContext,
  type CostCurrency,
} from '@canopy/ui-shared/components/cost';
import { useAiCreditsOnlyBilling } from '@/hooks/useAiCreditsOnlyBilling';

export function DesktopCostCurrencyProvider({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  const creditsOnly = useAiCreditsOnlyBilling();
  const currency = useMemo<CostCurrency>(
    () => ({
      kind: 'credits',
      usdPerCredit: AI_CREDIT_USD_PER_CREDIT,
      creditsOnly,
    }),
    [creditsOnly],
  );
  return (
    <CostCurrencyContext.Provider value={currency}>
      {children}
    </CostCurrencyContext.Provider>
  );
}

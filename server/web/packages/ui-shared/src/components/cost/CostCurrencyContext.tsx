import { createContext, useContext } from 'react';
import { USD_COST_CURRENCY, type CostCurrency } from './cost-format';

export const CostCurrencyContext =
  createContext<CostCurrency>(USD_COST_CURRENCY);

export function useCostCurrency(): CostCurrency {
  return useContext(CostCurrencyContext);
}

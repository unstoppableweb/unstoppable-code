import { createContext, useContext, type JSX, type ReactNode } from 'react';

const PrHoverCardsContext = createContext(false);

export function PrHoverCardsProvider({
  value,
  children,
}: {
  readonly value: boolean;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <PrHoverCardsContext.Provider value={value}>
      {children}
    </PrHoverCardsContext.Provider>
  );
}

export function usePrHoverCards(): boolean {
  return useContext(PrHoverCardsContext);
}

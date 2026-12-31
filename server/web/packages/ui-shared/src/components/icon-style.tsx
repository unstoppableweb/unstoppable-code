import { createContext, useContext, type JSX, type ReactNode } from 'react';

export type IconStyle = 'classic' | 'central';

const IconStyleContext = createContext<IconStyle>('classic');

export function IconStyleProvider({
  value,
  children,
}: {
  readonly value: IconStyle;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <IconStyleContext.Provider value={value}>
      {children}
    </IconStyleContext.Provider>
  );
}

export function useIconStyle(): IconStyle {
  return useContext(IconStyleContext);
}

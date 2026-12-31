import { createContext, useContext, type JSX, type ReactNode } from 'react';

export type ContextMenuPlacement = 'anchored' | 'cursor';

const ContextMenuPlacementContext =
  createContext<ContextMenuPlacement>('anchored');

export function ContextMenuPlacementProvider({
  value,
  children,
}: {
  readonly value: ContextMenuPlacement;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <ContextMenuPlacementContext.Provider value={value}>
      {children}
    </ContextMenuPlacementContext.Provider>
  );
}

export function useContextMenuPlacement(): ContextMenuPlacement {
  return useContext(ContextMenuPlacementContext);
}

export const CONTEXT_MENU_POINTER_OFFSET = 2;

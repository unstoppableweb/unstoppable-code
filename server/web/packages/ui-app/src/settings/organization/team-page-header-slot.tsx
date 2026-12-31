'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

export const TeamPageHeaderSlotContext = createContext<
  HTMLElement | null | undefined
>(undefined);

export function TeamPageHeaderActions({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element | null {
  const slot = useContext(TeamPageHeaderSlotContext);
  if (slot === undefined) {
    return (
      <div className="flex items-center justify-end gap-2">{children}</div>
    );
  }
  return slot === null ? null : createPortal(children, slot);
}

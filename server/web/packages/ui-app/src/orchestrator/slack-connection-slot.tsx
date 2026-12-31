'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';

export interface SlackConnectionSlotProps {
  readonly listening: boolean;
  readonly onChanged: () => void;
  readonly testIdPrefix: string;
}

export type SlackConnectionSlot = (
  props: SlackConnectionSlotProps,
) => ReactNode;

const SlackConnectionSlotContext = createContext<SlackConnectionSlot | null>(
  null,
);

export function SlackConnectionSlotProvider({
  slot,
  children,
}: {
  readonly slot: SlackConnectionSlot | null;
  readonly children: ReactNode;
}): JSX.Element {
  return (
    <SlackConnectionSlotContext.Provider value={slot}>
      {children}
    </SlackConnectionSlotContext.Provider>
  );
}

export function useSlackConnectionSlot(): SlackConnectionSlot | null {
  return useContext(SlackConnectionSlotContext);
}

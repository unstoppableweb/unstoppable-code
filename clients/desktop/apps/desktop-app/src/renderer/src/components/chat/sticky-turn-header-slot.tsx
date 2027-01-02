import {
  createContext,
  useContext,
  useMemo,
  useState,
  type JSX,
  type ReactNode,
  type RefCallback,
} from 'react';
import { createPortal } from 'react-dom';

const StickyTurnHeaderSlotContext = createContext<HTMLElement | null>(null);

export function StickyTurnHeaderPortal({
  children,
}: {
  children: ReactNode;
}): ReactNode {
  const slot = useContext(StickyTurnHeaderSlotContext);
  return slot ? createPortal(children, slot) : null;
}

export function StickyTurnHeaderSlotScope({
  children,
}: {
  children: (slotRef: RefCallback<HTMLDivElement>) => ReactNode;
}): JSX.Element {
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  const section = useMemo(() => children(setSlot), [children]);
  return (
    <StickyTurnHeaderSlotContext.Provider value={slot}>
      {section}
    </StickyTurnHeaderSlotContext.Provider>
  );
}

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

/**
 * The slot under a section's sticky prompt that its head turn's header
 * renders into (through a portal), so the prompt and the header pin as one
 * box: one backing, one bottom edge at the header's hairline, no measured
 * offset between them. `null` until the head mounts, and outside sections.
 */
const StickyTurnHeaderSlotContext = createContext<HTMLElement | null>(null);

/** Only the header needs to render again when its destination mounts. */
export function StickyTurnHeaderPortal({
  children,
}: {
  children: ReactNode;
}): ReactNode {
  const slot = useContext(StickyTurnHeaderSlotContext);
  return slot ? createPortal(children, slot) : null;
}

/**
 * Holds one section's slot. The sticky head receives the ref; the section's
 * portal reads the element from context.
 */
export function StickyTurnHeaderSlotScope({
  children,
}: {
  children: (slotRef: RefCallback<HTMLDivElement>) => ReactNode;
}): JSX.Element {
  const [slot, setSlot] = useState<HTMLDivElement | null>(null);
  // Attaching the ref changes the portal target, but none of the turns.
  // Reuse the section until its parent supplies new content.
  const section = useMemo(() => children(setSlot), [children]);
  return (
    <StickyTurnHeaderSlotContext.Provider value={slot}>
      {section}
    </StickyTurnHeaderSlotContext.Provider>
  );
}

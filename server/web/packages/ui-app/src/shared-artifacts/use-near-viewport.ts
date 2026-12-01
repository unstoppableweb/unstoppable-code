import { useEffect, useState } from 'react';

/**
 * True once `element` has come within `margin` of the viewport, and from
 * then on. The visual cards, file chips and gallery tiles wait for it before
 * reading anything (CAN-8230, CAN-8231, CAN-8241), so a long chat or gallery
 * doesn't read every card's state on open. Without IntersectionObserver it
 * is true at once.
 */
export function useNearViewport(
  element: HTMLElement | null,
  margin: string,
): boolean {
  const [near, setNear] = useState(false);
  useEffect(() => {
    if (near || element === null) return;
    const view = element.ownerDocument.defaultView;
    if (view === null || typeof view.IntersectionObserver !== 'function') {
      setNear(true);
      return;
    }
    const observer = new view.IntersectionObserver(
      (entries): void => {
        if (entries.some((entry) => entry.isIntersecting)) setNear(true);
      },
      { rootMargin: margin },
    );
    observer.observe(element);
    return (): void => observer.disconnect();
  }, [element, margin, near]);
  return near;
}

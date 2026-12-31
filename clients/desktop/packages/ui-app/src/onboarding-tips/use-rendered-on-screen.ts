import { useLayoutEffect, useState, type RefObject } from 'react';

/**
 * Whether an element is rendered on screen: not inside a `display: none` or
 * `visibility: hidden` ancestor. Unknown (false) until measured before the
 * first paint, so a hidden slot never claims the tip for a moment. A size
 * change is how a hidden page or tab shows again, so a ResizeObserver
 * re-checks then. Hosts without layout (a test DOM) count as shown.
 */
export function useRenderedOnScreen(
  ref: RefObject<HTMLElement | null>,
): boolean {
  const [shown, setShown] = useState(false);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element === null) return;
    if (typeof element.checkVisibility !== 'function') {
      setShown(true);
      return;
    }
    const check = (): void => {
      setShown(element.checkVisibility({ visibilityProperty: true }));
    };
    check();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(check);
    observer.observe(element);
    return (): void => observer.disconnect();
  }, [ref]);
  return shown;
}

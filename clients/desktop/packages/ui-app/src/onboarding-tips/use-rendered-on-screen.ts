import { useLayoutEffect, useState, type RefObject } from 'react';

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

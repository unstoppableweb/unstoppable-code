import { useEffect, type RefObject } from 'react';
import { getDocument } from '@canopy/ui-shared/panels';
import { suppressNextClick } from '@canopy/ui-shared/lib';

export function useCloseOnOutsideMouseDown(
  active: boolean,
  triggerRef: RefObject<HTMLElement | null>,
  contentRef: RefObject<HTMLElement | null>,
  onClose: () => void,
  includeNestedMenus = false,
): void {
  useEffect((): (() => void) | void => {
    if (!active) return;

    const doc = getDocument(triggerRef.current);

    const handler = (event: MouseEvent): void => {
      const NodeConstructor = doc.defaultView?.Node;
      if (!NodeConstructor || !(event.target instanceof NodeConstructor)) {
        return;
      }

      const insideTrigger =
        triggerRef.current && triggerRef.current.contains(event.target);
      const insideContent =
        contentRef.current && contentRef.current.contains(event.target);
      const ElementConstructor = doc.defaultView?.Element;
      const insideNestedMenu =
        includeNestedMenus &&
        ElementConstructor &&
        event.target instanceof ElementConstructor &&
        event.target.closest('[data-floating-menu-nested="true"]') !== null;
      if (!insideTrigger && !insideContent && !insideNestedMenu) {
        suppressNextClick(doc);
        onClose();
      }
    };

    doc.addEventListener('mousedown', handler);
    return (): void => doc.removeEventListener('mousedown', handler);
  }, [active, contentRef, onClose, triggerRef, includeNestedMenus]);
}

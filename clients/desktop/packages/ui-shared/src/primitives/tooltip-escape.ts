'use client';

import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import {
  escapeStartedInBoundary,
  registerShowingEscapeTooltip,
} from './useOverlayEscape';

export function isImeComposing(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

export function useTooltipEscape({
  active,
  triggerRef,
  onEscape,
}: {
  readonly active: boolean;
  readonly triggerRef: RefObject<HTMLElement | null>;
  readonly onEscape: () => void;
}): void {
  const onEscapeRef = useRef(onEscape);
  useLayoutEffect((): void => {
    onEscapeRef.current = onEscape;
  });

  useEffect((): (() => void) | undefined => {
    if (!active) return undefined;
    const ownerDocument = triggerRef.current?.ownerDocument;
    const view = ownerDocument?.defaultView;
    if (!ownerDocument || !view) return undefined;
    const unregister = registerShowingEscapeTooltip(ownerDocument);
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        isImeComposing(event) ||
        escapeStartedInBoundary(event.target, ownerDocument)
      ) {
        return;
      }
      event.preventDefault();
      onEscapeRef.current();
    };
    view.addEventListener('keydown', handleKeyDown);
    return (): void => {
      unregister();
      view.removeEventListener('keydown', handleKeyDown);
    };
  }, [active, triggerRef]);
}

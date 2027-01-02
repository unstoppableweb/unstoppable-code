import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

interface LayoutBox {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface FlipBoxOptions {
  readonly durationMs: number;
  readonly easing: string;
  readonly snap?: boolean;
}

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

function isHtmlElement(node: Element): node is HTMLElement {
  return 'offsetLeft' in node && 'offsetParent' in node;
}

function layoutBoxOf(element: HTMLElement): LayoutBox {
  const parent = element.parentElement;
  const shared =
    parent !== null &&
    isHtmlElement(parent) &&
    element.offsetParent !== parent &&
    parent.offsetParent === element.offsetParent;
  return {
    left: element.offsetLeft - (shared ? parent.offsetLeft : 0),
    top: element.offsetTop - (shared ? parent.offsetTop : 0),
    width: element.offsetWidth,
    height: element.offsetHeight,
  };
}

function sameBox(a: LayoutBox, b: LayoutBox): boolean {
  return (
    a.left === b.left &&
    a.top === b.top &&
    a.width === b.width &&
    a.height === b.height
  );
}

function drawnBoxOf(element: HTMLElement, laidOut: LayoutBox): LayoutBox {
  const view = element.ownerDocument.defaultView;
  const transform = view?.getComputedStyle(element).transform;
  if (!view || !transform || transform === 'none') return laidOut;
  const matrix = new view.DOMMatrixReadOnly(transform);
  return {
    left: laidOut.left + matrix.e,
    top: laidOut.top + matrix.f,
    width: laidOut.width * matrix.a,
    height: laidOut.height * matrix.d,
  };
}

function reducedMotion(element: HTMLElement): boolean {
  const view = element.ownerDocument.defaultView;
  return (
    typeof view?.matchMedia === 'function' &&
    view.matchMedia(REDUCED_MOTION_QUERY).matches
  );
}

export function useFlipBox(
  ref: RefObject<HTMLElement | null>,
  { durationMs, easing, snap = false }: FlipBoxOptions,
): void {
  const previousRef = useRef<{
    readonly element: HTMLElement;
    readonly box: LayoutBox;
  } | null>(null);
  const animationRef = useRef<Animation | null>(null);
  const observerRef = useRef<{
    readonly element: HTMLElement;
    readonly observer: ResizeObserver;
  } | null>(null);

  useEffect(
    () => (): void => {
      observerRef.current?.observer.disconnect();
      observerRef.current = null;
    },
    [],
  );

  useLayoutEffect(() => {
    const element = ref.current;
    if (observerRef.current?.element !== element) {
      observerRef.current?.observer.disconnect();
      observerRef.current = null;
      const Observer = element?.ownerDocument.defaultView?.ResizeObserver;
      if (element && typeof Observer === 'function') {
        const observer = new Observer(() => {
          if (previousRef.current?.element === element) {
            previousRef.current = { element, box: layoutBoxOf(element) };
          }
        });
        observer.observe(element);
        observerRef.current = { element, observer };
      }
    }
    if (!element) {
      previousRef.current = null;
      return;
    }
    const next = layoutBoxOf(element);
    const previous =
      previousRef.current?.element === element ? previousRef.current.box : null;
    previousRef.current = { element, box: next };
    if (!previous || sameBox(previous, next)) return;
    const from = snap ? next : drawnBoxOf(element, previous);
    animationRef.current?.cancel();
    animationRef.current = null;
    if (
      snap ||
      next.width <= 0 ||
      next.height <= 0 ||
      typeof element.animate !== 'function' ||
      reducedMotion(element)
    ) {
      return;
    }
    const dx = from.left - next.left;
    const dy = from.top - next.top;
    const sx = from.width / next.width;
    const sy = from.height / next.height;
    animationRef.current = element.animate(
      [
        { transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})` },
        { transform: 'none' },
      ],
      { duration: durationMs, easing },
    );
  });
}

import { useEffect, useState } from 'react';

/**
 * True once `element` has come within `margin` of the viewport, and from
 * then on. The visual cards, file chips and gallery tiles wait for it before
 * reading anything (CAN-8230, CAN-8231, CAN-8241), so a long chat or gallery
 * doesn't read every card's state on open. Without IntersectionObserver it
 * is true at once.
 *
 * Every element a window watches at one margin shares one observer
 * (CAN-8327), so a chat with hundreds of file chips runs one intersection
 * pass per frame, and the chips that come near together update together.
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
    return watchNearViewport(view, element, margin, () => setNear(true));
  }, [element, margin, near]);
  return near;
}

interface SharedObserver {
  readonly observer: IntersectionObserver;
  /** What each watched element calls once it comes near. */
  readonly callbacks: Map<Element, Set<() => void>>;
}

const observers = new WeakMap<Window, Map<string, SharedObserver>>();

/**
 * Calls `onNear` once `element` comes within `margin` of `view`'s viewport.
 * Returns the function that stops watching; an element that came near is no
 * longer watched. The observer goes away with its last element.
 */
function watchNearViewport(
  view: Window & typeof globalThis,
  element: Element,
  margin: string,
  onNear: () => void,
): () => void {
  let byMargin = observers.get(view);
  if (byMargin === undefined) {
    byMargin = new Map();
    observers.set(view, byMargin);
  }
  const margins = byMargin;
  let shared = margins.get(margin);
  if (shared === undefined) {
    const callbacks = new Map<Element, Set<() => void>>();
    const observer = new view.IntersectionObserver(
      (entries): void => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const waiting = callbacks.get(entry.target);
          if (waiting === undefined) continue;
          callbacks.delete(entry.target);
          observer.unobserve(entry.target);
          for (const callback of waiting) callback();
        }
        if (callbacks.size === 0 && margins.get(margin)?.observer === observer)
          release(margins, margin, observer);
      },
      { rootMargin: margin },
    );
    shared = { observer, callbacks };
    margins.set(margin, shared);
  }
  const { observer, callbacks } = shared;
  const waiting = callbacks.get(element) ?? new Set<() => void>();
  if (waiting.size === 0) {
    callbacks.set(element, waiting);
    observer.observe(element);
  }
  waiting.add(onNear);
  return (): void => {
    if (callbacks.get(element) !== waiting || !waiting.delete(onNear)) return;
    if (waiting.size > 0) return;
    callbacks.delete(element);
    observer.unobserve(element);
    if (callbacks.size === 0) release(margins, margin, observer);
  };
}

function release(
  margins: Map<string, SharedObserver>,
  margin: string,
  observer: IntersectionObserver,
): void {
  observer.disconnect();
  if (margins.get(margin)?.observer === observer) margins.delete(margin);
}

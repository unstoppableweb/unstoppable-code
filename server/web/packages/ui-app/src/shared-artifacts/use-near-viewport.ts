import { useEffect, useState } from 'react';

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
  readonly callbacks: Map<Element, Set<() => void>>;
}

const observers = new WeakMap<Window, Map<string, SharedObserver>>();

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

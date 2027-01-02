'use client';

import { useCallback, type RefCallback } from 'react';

interface Entry {
  element: HTMLElement;
  visible: boolean;
  start: (() => Animation | undefined) | undefined;
  animation?: Animation | undefined;
  cleanup(): void;
}
interface VisibilityController {
  add(element: HTMLElement, entry: Entry): () => void;
}
const documents = new WeakMap<Document, VisibilityController>();

function createVisibilityController(document: Document): VisibilityController {
  const entries = new Map<Element, Entry>();
  const view = document.defaultView;
  const motion = view?.matchMedia?.('(prefers-reduced-motion: reduce)');
  const update = (): void => {
    const started: HTMLElement[] = [];
    for (const [element, entry] of entries) {
      if (element.ownerDocument !== document) {
        entry.cleanup();
        attach(entry.element, entry);
        continue;
      }
      const active = entry.visible && !document.hidden && !motion?.matches;
      const value = String(active);
      if (element.getAttribute('data-canopy-motion-active') !== value) {
        element.setAttribute('data-canopy-motion-active', value);
        if (active) {
          entry.animation = entry.start?.();
          started.push(entry.element);
        } else entry.animation?.cancel();
      }
    }
    for (const element of started) alignToDocumentClock(element);
  };
  let updatePending = false;
  const scheduleUpdate = (): void => {
    if (updatePending) return;
    updatePending = true;
    queueMicrotask(() => {
      updatePending = false;
      update();
    });
  };
  const observer = view?.IntersectionObserver
    ? new view.IntersectionObserver((changes) => {
        for (const change of changes) {
          const entry = entries.get(change.target);
          if (entry) entry.visible = change.isIntersecting;
        }
        update();
      })
    : null;
  const adoptionObserver = view?.MutationObserver
    ? new view.MutationObserver((changes) => {
        if (changes.some((change) => change.removedNodes.length > 0)) update();
      })
    : null;
  adoptionObserver?.observe(document, { childList: true, subtree: true });
  document.addEventListener('visibilitychange', update);
  motion?.addEventListener('change', update);
  return {
    add(element, entry) {
      entry.visible = true;
      entries.set(element, entry);
      observer?.observe(element);
      scheduleUpdate();
      return (): void => {
        entry.animation?.cancel();
        observer?.unobserve(element);
        entries.delete(element);
        element.removeAttribute('data-canopy-motion-active');
        if (entries.size > 0) scheduleUpdate();
        else {
          observer?.disconnect();
          adoptionObserver?.disconnect();
          document.removeEventListener('visibilitychange', update);
          motion?.removeEventListener('change', update);
          documents.delete(document);
        }
      };
    },
  };
}

function alignToDocumentClock(element: HTMLElement): void {
  if (typeof element.getAnimations !== 'function') return;
  for (const animation of element.getAnimations({ subtree: true })) {
    if (
      animation.timeline === element.ownerDocument.timeline &&
      animation.effect?.getTiming().iterations === Infinity
    )
      animation.startTime = 0;
  }
}

function attach(element: HTMLElement, entry: Entry): void {
  const document = element.ownerDocument;
  let controller = documents.get(document);
  if (!controller) {
    controller = createVisibilityController(document);
    documents.set(document, controller);
  }
  entry.cleanup = controller.add(element, entry);
}

export function useContinuousMotion<T extends HTMLElement>(
  enabled = true,
  start?: () => Animation | undefined,
): RefCallback<T> {
  return useCallback(
    (element) => {
      if (!element || !enabled) return;
      const entry: Entry = {
        element,
        start,
        visible: false,
        cleanup: () => {},
      };
      attach(element, entry);
      return (): void => entry.cleanup();
    },
    [enabled, start],
  );
}

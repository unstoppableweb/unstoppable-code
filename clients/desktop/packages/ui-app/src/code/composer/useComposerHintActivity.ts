'use client';

import { useEffect, useState, type RefObject } from 'react';

export function useComposerHintActivity(
  ref: RefObject<HTMLElement | null>,
  enabled: boolean,
): { active: boolean; composing: boolean } {
  const [visible, setVisible] = useState(false);
  const [composing, setComposing] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node) {
      setComposing(false);
      setVisible(false);
      return;
    }
    const start = (): void => setComposing(true);
    const end = (): void => setComposing(false);
    node.addEventListener('compositionstart', start, true);
    node.addEventListener('compositionend', end, true);
    const stopComposition = (): void => {
      node.removeEventListener('compositionstart', start, true);
      node.removeEventListener('compositionend', end, true);
    };
    if (!enabled) {
      setVisible(false);
      return stopComposition;
    }
    const view = node.ownerDocument.defaultView ?? window;
    const update = (): void => setVisible(node.getClientRects().length > 0);
    let frame: number | null = null;
    let task: number | null = null;
    const schedule = (): void => {
      if (frame !== null || task !== null) return;
      frame = view.requestAnimationFrame(() => {
        frame = null;
        task = view.setTimeout(() => {
          task = null;
          update();
        }, 0);
      });
    };
    const resize =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    resize?.observe(node);
    const observer = new MutationObserver(schedule);
    if (!resize) {
      for (
        let ancestor: HTMLElement | null = node;
        ancestor;
        ancestor = ancestor.parentElement
      ) {
        observer.observe(ancestor, {
          attributes: true,
          attributeFilter: ['class', 'style', 'hidden'],
        });
      }
    }
    schedule();
    return (): void => {
      observer.disconnect();
      resize?.disconnect();
      if (frame !== null) view.cancelAnimationFrame(frame);
      if (task !== null) view.clearTimeout(task);
      stopComposition();
    };
  }, [ref, enabled]);
  return { active: enabled && visible, composing };
}

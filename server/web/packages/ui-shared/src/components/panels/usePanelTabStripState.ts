'use client';

import { useEffect, useState, type RefObject } from 'react';

export const PANEL_TAB_UNREAD_ATTRIBUTE = 'data-unread';

export const UNREAD_DOT_DELAY_MS = 400;

const DEFAULT_TAB_WIDTH_PX = 224;
const TAB_GAP_PX = 4;
const STRIP_PADDING_PX = 4;

export interface PanelTabStripState {
  readonly crowded: boolean;
  readonly unreadOutOfView: boolean;
}

export function usePanelTabStripState(
  stripRef: RefObject<HTMLElement | null>,
  pinnedStripRef: RefObject<HTMLElement | null>,
  listRootRef: RefObject<HTMLElement | null>,
  enabled: boolean,
  hasPinnedStrip: boolean,
): PanelTabStripState {
  const [crowded, setCrowded] = useState(false);
  const [unreadOutOfView, setUnreadOutOfView] = useState(false);

  useEffect(() => {
    const strip = stripRef.current;
    if (!enabled || !strip) return undefined;
    const view = strip.ownerDocument.defaultView;
    if (!view) return undefined;
    let pending: boolean | null = null;
    let timer: number | null = null;

    const measure = (): void => {
      const tabs = Array.from(
        strip.querySelectorAll<HTMLElement>('.canopy-panel-tab'),
      );
      const width =
        Number.parseFloat(
          view
            .getComputedStyle(strip)
            .getPropertyValue('--canopy-panel-tab-width'),
        ) || DEFAULT_TAB_WIDTH_PX;
      const needed =
        tabs.length * width +
        Math.max(0, tabs.length - 1) * TAB_GAP_PX +
        STRIP_PADDING_PX * 2;
      const listWidth = listRootRef.current?.offsetWidth ?? 0;
      const pinned = pinnedStripRef.current;
      const pinnedOverflows =
        pinned !== null && pinned.scrollWidth - pinned.clientWidth > 1;
      setCrowded(
        pinnedOverflows || needed > strip.clientWidth + listWidth + 0.5,
      );

      const unreadOutOf = (container: HTMLElement): boolean => {
        const box = container.getBoundingClientRect();
        return Array.from(
          container.querySelectorAll<HTMLElement>('.canopy-panel-tab'),
        ).some((tab) => {
          if (tab.dataset.active === 'true') return false;
          if (!tab.querySelector(`[${PANEL_TAB_UNREAD_ATTRIBUTE}]`)) {
            return false;
          }
          const rect = tab.getBoundingClientRect();
          return rect.left < box.left - 0.5 || rect.right > box.right + 0.5;
        });
      };
      const hidden =
        unreadOutOf(strip) || (pinned !== null && unreadOutOf(pinned));
      if (hidden === pending) return;
      pending = hidden;
      if (timer !== null) view.clearTimeout(timer);
      timer = view.setTimeout(() => {
        timer = null;
        setUnreadOutOfView(hidden);
      }, UNREAD_DOT_DELAY_MS);
    };

    const strips = [strip, pinnedStripRef.current].filter(
      (element): element is HTMLElement => element !== null,
    );
    const resize =
      'ResizeObserver' in view ? new view.ResizeObserver(measure) : null;
    const mutation = new view.MutationObserver(measure);
    for (const element of strips) {
      resize?.observe(element);
      mutation.observe(element, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: [PANEL_TAB_UNREAD_ATTRIBUTE, 'data-active'],
      });
      element.addEventListener('scroll', measure, { passive: true });
    }
    measure();
    return (): void => {
      if (timer !== null) view.clearTimeout(timer);
      resize?.disconnect();
      mutation.disconnect();
      for (const element of strips) {
        element.removeEventListener('scroll', measure);
      }
    };
  }, [stripRef, pinnedStripRef, listRootRef, enabled, hasPinnedStrip]);

  return { crowded, unreadOutOfView };
}

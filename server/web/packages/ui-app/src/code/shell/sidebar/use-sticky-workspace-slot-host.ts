'use client';

import { useLayoutEffect, useState } from 'react';
import { SIDEBAR_ROOT_SELECTOR } from './sidebar-surfaces';
import {
  findStickyWorkspaceSlotHost,
  STICKY_WORKSPACE_SLOT_SELECTOR,
} from './sticky-workspace-slot';

export function useStickyWorkspaceSlotHost(
  anchor: HTMLElement | null,
  workspaceId: string,
): HTMLElement | null {
  const [host, setHost] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const found = findStickyWorkspaceSlotHost(anchor, workspaceId);
    setHost(found);
    if (found !== null || anchor === null) return undefined;
    const rail = anchor.closest<HTMLElement>(SIDEBAR_ROOT_SELECTOR);
    if (rail === null) return undefined;
    const scope =
      rail.querySelector<HTMLElement>(STICKY_WORKSPACE_SLOT_SELECTOR) ?? rail;
    const observer = new MutationObserver((): void => {
      const next = findStickyWorkspaceSlotHost(anchor, workspaceId);
      if (next === null) return;
      observer.disconnect();
      setHost(next);
    });
    observer.observe(scope, { childList: true, subtree: true });
    return (): void => observer.disconnect();
  }, [anchor, workspaceId]);
  return host;
}

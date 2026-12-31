'use client';

import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react';
import { OverlayScrollArea } from '@canopy/ui-shared/components';

const REGION_CAP =
  'max-h-[min(12rem,calc(var(--background-drawer-list-max)_-_10rem))]';
export const TAIL_LINES = 12;
export const TAIL_CAP =
  'min(10.5rem, calc(var(--background-drawer-list-max) - 8rem))';
export const GROUP_LABEL_PX = 28;

export function revealInList(
  list: HTMLElement,
  row: HTMLElement,
  topInset: number,
): void {
  const bounds = list.getBoundingClientRect();
  const box = row.getBoundingClientRect();
  const above = box.top - (bounds.top + topInset);
  const below = box.bottom - bounds.bottom;
  if (above < 0) list.scrollTop += above;
  else if (below > 0) list.scrollTop += Math.min(below, above);
}

export function useDrawerClock(running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return (): void => window.clearInterval(timer);
  }, [running]);
  return now;
}

export function CappedRegion({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, []);
  return (
    <OverlayScrollArea
      viewportClassName={`${REGION_CAP} overflow-x-hidden`}
      viewportRef={ref}
      edgeFadeSize={12}
    >
      {children}
    </OverlayScrollArea>
  );
}

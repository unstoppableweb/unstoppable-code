export const SIDEBAR_NAVIGATION_MASK_EDGE_PX = 12;

export interface SidebarNavigationMaskStops {
  readonly start: number;
  readonly end: number;
}

export function sidebarNavigationMaskStops(
  scrollTop: number,
  navOffsetTop: number,
  navHeight: number,
): SidebarNavigationMaskStops {
  const raw =
    scrollTop > 0 ? scrollTop - navOffsetTop : -SIDEBAR_NAVIGATION_MASK_EDGE_PX;
  const start = navHeight > 0 ? Math.min(raw, navHeight) : raw;
  return { start, end: start + SIDEBAR_NAVIGATION_MASK_EDGE_PX };
}

export function applySidebarNavigationMask(
  nav: HTMLElement,
  stops: SidebarNavigationMaskStops,
): void {
  const write = (name: string, value: string): void => {
    if (nav.style.getPropertyValue(name) !== value) {
      nav.style.setProperty(name, value);
    }
  };
  write('--sidebar-new-task-mask-start', `${stops.start}px`);
  write('--sidebar-new-task-mask-end', `${stops.end}px`);
}

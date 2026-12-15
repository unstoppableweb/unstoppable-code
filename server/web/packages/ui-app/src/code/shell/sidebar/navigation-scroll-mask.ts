/**
 * The top menu's scroll fade, shared by desktop's rail and the portal's
 * (CAN-10098). The nav rows (Workflows, Customize, Feed, ...) sit at the top
 * of the scroll viewport under a fixed New task row; as they scroll away, a
 * 12px ramp stays pinned to the viewport's top edge so they fade out instead
 * of being cut. `.sidebar-new-task-scroll-mask` in `canopy-tokens-core.css`
 * reads the two stops this returns.
 */
export const SIDEBAR_NAVIGATION_MASK_EDGE_PX = 12;

export interface SidebarNavigationMaskStops {
  /** `--sidebar-new-task-mask-start`, in px from the nav block's top. */
  readonly start: number;
  /** `--sidebar-new-task-mask-end`, in px from the nav block's top. */
  readonly end: number;
}

/**
 * `navOffsetTop` is the nav block's top in the viewport's scroll frame, and
 * `navHeight` its height (0 when unmeasured). At rest the ramp sits above the
 * block, so nothing is masked. Once the block has scrolled fully away the stop
 * is clamped, so steady scrolling does not rewrite the styles on every event.
 */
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

/** Writes {@link sidebarNavigationMaskStops} onto the masked nav block. */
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

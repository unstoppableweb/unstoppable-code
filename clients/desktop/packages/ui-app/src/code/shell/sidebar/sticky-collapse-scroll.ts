const anchorSuspensions = new WeakMap<
  HTMLElement,
  { depth: number; previous: string }
>();

function suspendOverflowAnchor(viewport: HTMLElement): void {
  const held = anchorSuspensions.get(viewport);
  if (held) {
    held.depth += 1;
    return;
  }
  anchorSuspensions.set(viewport, {
    depth: 1,
    previous: viewport.style.overflowAnchor,
  });
  viewport.style.overflowAnchor = 'none';
}

function resumeOverflowAnchor(viewport: HTMLElement): void {
  const held = anchorSuspensions.get(viewport);
  if (!held) return;
  held.depth -= 1;
  if (held.depth > 0) return;
  anchorSuspensions.delete(viewport);
  viewport.style.overflowAnchor = held.previous;
}

export function scheduleStickyCollapseScrollAdjust(
  sectionRoot: HTMLElement | null,
): void {
  if (!sectionRoot) return;
  const viewport = sectionRoot.closest<HTMLElement>(
    '[data-testid="sidebar-scroll-container"]',
  );
  const header = sectionRoot.querySelector<HTMLElement>(
    '.sidebar-workspace-sticky-header, [data-sidebar-workspace-header]',
  );
  if (!viewport || !header) return;

  const workspaceId = sectionRoot.dataset.sidebarWorkspaceId;
  const stickySlot = viewport.querySelector<HTMLElement>(
    '[data-testid="sidebar-sticky-workspace-slot"]',
  );
  const ownsProjectedSlot =
    workspaceId !== undefined &&
    stickySlot?.hidden === false &&
    stickySlot.dataset.activeWorkspaceId === workspaceId;
  const stuckOffset =
    header.getBoundingClientRect().top -
    sectionRoot.getBoundingClientRect().top;
  if (!ownsProjectedSlot && stuckOffset <= 1) return;
  const projectedSlotTop =
    ownsProjectedSlot && stickySlot
      ? stickySlot.getBoundingClientRect().top
      : null;

  suspendOverflowAnchor(viewport);
  requestAnimationFrame(() => {
    try {
      if (sectionRoot.getAttribute('data-workspace-expanded') !== 'false') {
        return;
      }
      const controls = viewport.querySelector<HTMLElement>(
        '[data-testid="sidebar-more-sticky-container"]',
      );
      if (!controls || !viewport.contains(header)) return;
      const headerTop = header.getBoundingClientRect().top;
      const controlsBottom = controls.getBoundingClientRect().bottom;
      const visibleHeaderTop =
        projectedSlotTop === null
          ? controlsBottom
          : Math.max(controlsBottom, projectedSlotTop);
      if (headerTop >= visibleHeaderTop - 0.5) return;
      viewport.scrollTop = Math.max(
        0,
        viewport.scrollTop + headerTop - visibleHeaderTop,
      );
      viewport.dispatchEvent(new Event('scroll', { bubbles: true }));
    } finally {
      requestAnimationFrame(() => {
        resumeOverflowAnchor(viewport);
      });
    }
  });
}

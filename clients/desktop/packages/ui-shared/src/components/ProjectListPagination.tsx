'use client';

import { useLayoutEffect, useRef, type JSX } from 'react';
import { SidebarMoreRow } from './SidebarMoreRow';

export interface ProjectListPaginationProps {
  readonly remainingCount: number;
  readonly expanded: boolean;
  readonly onShowMore: () => void;
  readonly onShowLess: () => void;
  readonly touchTargets?: boolean;
}

/**
 * The project list's one More row, shared by desktop and web: `More` with the
 * projects still hidden on the right until every project shows, then `Less`.
 * It is a single row, never a More and a Less side by side.
 */
export function ProjectListPagination({
  remainingCount,
  expanded,
  onShowMore,
  onShowLess,
  touchTargets = false,
}: ProjectListPaginationProps): JSX.Element | null {
  const containerRef = useRef<HTMLDivElement>(null);
  const restoreFocus = useRef(false);
  useLayoutEffect(() => {
    if (!restoreFocus.current) return;
    restoreFocus.current = false;
    // The row stays put when it turns from More to Less; keep its focus.
    containerRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
  }, [remainingCount, expanded]);
  if (remainingCount === 0 && !expanded) return null;

  return (
    <div
      ref={containerRef}
      className="mt-px flex flex-col gap-px"
      data-testid="sidebar-projects-pagination"
    >
      {remainingCount > 0 && (
        <SidebarMoreRow
          expanded={false}
          count={remainingCount}
          testId="sidebar-projects-show-more"
          ariaLabel={`Show more projects (${remainingCount} remaining)`}
          touchTarget={touchTargets}
          onToggle={() => {
            restoreFocus.current = true;
            onShowMore();
          }}
        />
      )}
      {remainingCount === 0 && expanded && (
        <SidebarMoreRow
          expanded
          testId="sidebar-projects-show-less"
          ariaLabel="Less, show fewer projects"
          touchTarget={touchTargets}
          onToggle={() => {
            restoreFocus.current = true;
            onShowLess();
          }}
        />
      )}
    </div>
  );
}

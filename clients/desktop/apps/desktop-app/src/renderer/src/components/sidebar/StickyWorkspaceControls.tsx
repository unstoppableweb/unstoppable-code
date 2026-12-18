import type { JSX, ReactNode } from 'react';

/**
 * The More control, pinned as its own row at the top of the sticky stack.
 * It is a navigation control rather than part of the Projects header, so it
 * sits above the Chats section instead of between Chats and Projects.
 */
export function MoreStickyLead({
  lead,
}: {
  readonly lead?: ReactNode;
}): JSX.Element | null {
  if (lead === undefined) return null;
  return (
    <div
      className="sticky top-px z-40"
      data-sidebar-more-lead=""
      data-testid="sidebar-more-sticky-lead"
    >
      {lead}
    </div>
  );
}

interface StickyWorkspaceControlsProps {
  readonly lead?: ReactNode;
  readonly workspaceHeader?: ReactNode;
  readonly workspaceSlot?: ReactNode;
}

export function StickyWorkspaceControls({
  lead,
  workspaceHeader,
  workspaceSlot,
}: StickyWorkspaceControlsProps): JSX.Element {
  return (
    <div
      className="sidebar-sticky-workspace-controls sticky z-30"
      style={{
        top: 'calc(1px + var(--sidebar-more-height, 0px) + var(--sidebar-chats-header-height, 0px))',
      }}
      data-testid="sidebar-more-sticky-container"
    >
      {lead}
      <div
        aria-hidden="true"
        className="h-3"
        data-testid="sidebar-more-workspaces-gap"
      />
      {workspaceHeader}
      {workspaceHeader !== undefined && (
        <>
          {/* Pinned copies of the SELECTED worktree / work entry and its
              project header. The selected project's section portals its
              copies into these hosts; AppSidebar's scroll sync reveals the
              group while the selected row would otherwise scroll out above,
              seating it where the project slot normally sits (the slot then
              shifts below the pinned pair via the pin-height var). */}
          <div
            aria-hidden="true"
            className="sidebar-selected-pin-top pointer-events-none z-20"
            data-sidebar-selected-pin-top=""
            data-testid="sidebar-selected-pin-top"
            hidden
          >
            <div
              className="pointer-events-auto"
              data-sidebar-selected-pin-part="header"
            />
            <div
              className="pointer-events-auto"
              data-sidebar-selected-pin-part="group-header"
            />
            <div
              className="pointer-events-auto"
              data-sidebar-selected-pin-part="row"
            />
          </div>
          {/* The slot is a stable child of the sticky controls group. Real
              project rows stay in document flow and portal only their
              interactive header chrome into these hidden hosts. */}
          <div
            aria-hidden="true"
            className="sidebar-sticky-workspace-slot pointer-events-none z-10"
            data-sidebar-sticky-workspace-slot=""
            data-testid="sidebar-sticky-workspace-slot"
            hidden
          >
            {workspaceSlot}
          </div>
        </>
      )}
    </div>
  );
}

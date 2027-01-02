import type { JSX, ReactNode } from 'react';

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
        top: 'calc(1px + var(--sidebar-sticky-stack-height, 0px))',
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

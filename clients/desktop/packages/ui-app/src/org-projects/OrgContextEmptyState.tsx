'use client';

// ---------------------------------------------------------------------------
// The empty organization sidebar (CAN-2954, CAN-3386), rendered by both the
// desktop sidebar and the web portal's (CAN-3537).
//
// An empty Projects list is one `None found` row under the Projects header,
// the same row an empty Chats section lists (CAN-3550). The sidebar lists only
// set-up projects, so an empty list does not mean the organization has none:
// the Projects header's "+" stays on screen while the list is empty and opens
// the host's Add project dialog.
//
// A catalog that could not be read is not empty: `unavailable` says so
// instead of `None found`, on desktop and web alike.
// ---------------------------------------------------------------------------

import type { JSX } from 'react';
import { Notice } from '@canopy/ui-shared/components';
import { SidebarNoneFoundRow } from '../code/shell/sidebar';

export function OrgContextEmptyState({
  unavailable = false,
}: {
  /** The organization's project catalog could not be read. */
  readonly unavailable?: boolean;
} = {}): JSX.Element {
  if (unavailable) {
    return (
      <div className="px-2" data-testid="sidebar-context-catalog-unavailable">
        <Notice>Couldn&apos;t load projects. Check your connection.</Notice>
      </div>
    );
  }
  return (
    <div data-testid="sidebar-context-empty-state">
      <SidebarNoneFoundRow labelTestId="sidebar-context-empty-state-label" />
    </div>
  );
}

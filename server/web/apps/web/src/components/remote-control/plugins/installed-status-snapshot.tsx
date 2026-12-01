'use client';

import {
  EMPTY_INSTALLED_STATUS_SNAPSHOT,
  type InstalledStatusSnapshot,
} from '@canopy/ui-app/capability';
import {
  createContext,
  useContext,
  useState,
  type JSX,
  type ReactNode,
} from 'react';

type SnapshotSlot = readonly [
  InstalledStatusSnapshot,
  (snapshot: InstalledStatusSnapshot) => void,
];

const InstalledStatusSnapshotContext = createContext<SnapshotSlot | null>(null);

/**
 * Holds Customize's status-filter membership for the plugins section
 * (CAN-4838). An entry detail is its own route, so the page and its list
 * unmount; the section layout outlives that round-trip, and leaving the
 * section discards the snapshot with it.
 */
export function InstalledStatusSnapshotProvider({
  children,
}: {
  readonly children: ReactNode;
}): JSX.Element {
  const slot = useState(EMPTY_INSTALLED_STATUS_SNAPSHOT);
  return (
    <InstalledStatusSnapshotContext.Provider value={slot}>
      {children}
    </InstalledStatusSnapshotContext.Provider>
  );
}

/** The section's snapshot slot, or the caller's own outside the section. */
export function useInstalledStatusSnapshotSlot(): SnapshotSlot {
  const own = useState(EMPTY_INSTALLED_STATUS_SNAPSHOT);
  return useContext(InstalledStatusSnapshotContext) ?? own;
}

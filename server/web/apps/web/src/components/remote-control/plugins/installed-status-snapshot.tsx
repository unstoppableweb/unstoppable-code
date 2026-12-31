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

export function useInstalledStatusSnapshotSlot(): SnapshotSlot {
  const own = useState(EMPTY_INSTALLED_STATUS_SNAPSHOT);
  return useContext(InstalledStatusSnapshotContext) ?? own;
}

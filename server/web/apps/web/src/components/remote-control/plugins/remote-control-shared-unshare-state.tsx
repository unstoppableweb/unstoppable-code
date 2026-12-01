'use client';

import {
  createContext,
  useContext,
  useMemo,
  useState,
  useSyncExternalStore,
  type JSX,
  type ReactNode,
} from 'react';
import type { SharedLinkKind } from '@canopy/ui-app/sharing';

interface RemoteControlUnshareState {
  has: (kind: SharedLinkKind, id: string) => boolean;
  /** Whether the public directory card `publicId` of a `kind` was removed. */
  hasPublic: (kind: SharedLinkKind, publicId: string) => boolean;
  /**
   * Records the account share and its public directory card. The card uses
   * the share's own id unless `publicId` names a separate one (agents).
   */
  mark: (kind: SharedLinkKind, id: string, publicId?: string) => void;
  snapshot: () => number;
  subscribe: (listener: () => void) => () => void;
}

/** Lives in the account/session-keyed Marketplace layout, across detail navigation. */
export function createRemoteControlUnshareState(): RemoteControlUnshareState {
  const removed = new Set<string>();
  const listeners = new Set<() => void>();
  let revision = 0;
  return {
    has: (kind: SharedLinkKind, id: string): boolean =>
      removed.has(`${kind}:${id}`),
    hasPublic: (kind: SharedLinkKind, publicId: string): boolean =>
      removed.has(`public:${kind}:${publicId}`),
    mark(kind: SharedLinkKind, id: string, publicId?: string): void {
      removed.add(`${kind}:${id}`);
      removed.add(`public:${kind}:${publicId ?? id}`);
      revision += 1;
      for (const listener of listeners) listener();
    },
    snapshot: (): number => revision,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const Context = createContext<RemoteControlUnshareState | null>(null);

export function RemoteControlUnshareStateProvider({
  children,
  store,
}: {
  children: ReactNode;
  store?: RemoteControlUnshareState;
}): JSX.Element {
  const [own] = useState(createRemoteControlUnshareState);
  return <Context.Provider value={store ?? own}>{children}</Context.Provider>;
}

/** Standalone component hosts get an isolated store, never module-global user data. */
export function useRemoteControlUnshareState(): RemoteControlUnshareState {
  const provided = useContext(Context);
  const [own] = useState(createRemoteControlUnshareState);
  const state = provided ?? own;
  const revision = useSyncExternalStore(
    state.subscribe,
    state.snapshot,
    () => 0,
  );
  return useMemo(() => ({ ...state, revision }), [state, revision]);
}

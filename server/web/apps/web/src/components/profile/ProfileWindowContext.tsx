'use client';

import {
  createContext,
  useContext,
  useState,
  type JSX,
  type ReactNode,
} from 'react';

/** Which time window the profile hero and stat grid are showing. */
export type StatsWindow = 'lifetime' | 'recent' | 'week';

interface ProfileWindowValue {
  window: StatsWindow;
  setWindow: (window: StatsWindow) => void;
}

const ProfileWindowContext = createContext<ProfileWindowValue | null>(null);

interface ProfileWindowProviderProps {
  children: ReactNode;
}

/**
 * Holds the selected stats window ('lifetime' | 'recent' | 'week') so the client hero
 * and the client stat-grid switcher — which live in separate layout containers
 * with server components between them — share one source of truth. The
 * intervening header/heatmap/artifacts stay server components as provider
 * children.
 */
export function ProfileWindowProvider({
  children,
}: ProfileWindowProviderProps): JSX.Element {
  const [window, setWindow] = useState<StatsWindow>('lifetime');
  return (
    <ProfileWindowContext.Provider value={{ window, setWindow }}>
      {children}
    </ProfileWindowContext.Provider>
  );
}

/** Read the shared profile stats window. Must be used under a provider. */
export function useProfileWindow(): ProfileWindowValue {
  const value = useContext(ProfileWindowContext);
  if (!value) {
    throw new Error(
      'useProfileWindow must be used within a ProfileWindowProvider',
    );
  }
  return value;
}

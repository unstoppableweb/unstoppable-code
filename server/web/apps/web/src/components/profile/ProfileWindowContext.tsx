'use client';

import {
  createContext,
  useContext,
  useState,
  type JSX,
  type ReactNode,
} from 'react';

export type StatsWindow = 'lifetime' | 'recent' | 'week';

interface ProfileWindowValue {
  window: StatsWindow;
  setWindow: (window: StatsWindow) => void;
}

const ProfileWindowContext = createContext<ProfileWindowValue | null>(null);

interface ProfileWindowProviderProps {
  children: ReactNode;
}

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

export function useProfileWindow(): ProfileWindowValue {
  const value = useContext(ProfileWindowContext);
  if (!value) {
    throw new Error(
      'useProfileWindow must be used within a ProfileWindowProvider',
    );
  }
  return value;
}

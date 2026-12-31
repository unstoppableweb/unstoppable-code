'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';
import { backendApiBase } from '@/lib/backend-api/base';

const BackendApiBaseContext = createContext<string | null>(null);

export interface BackendApiBaseProviderProps {
  backendApiBase: string;
  children: ReactNode;
}

export function BackendApiBaseProvider({
  backendApiBase: base,
  children,
}: BackendApiBaseProviderProps): JSX.Element {
  return (
    <BackendApiBaseContext.Provider value={base}>
      {children}
    </BackendApiBaseContext.Provider>
  );
}

export function useBackendApiBase(): string {
  return useContext(BackendApiBaseContext) ?? backendApiBase();
}

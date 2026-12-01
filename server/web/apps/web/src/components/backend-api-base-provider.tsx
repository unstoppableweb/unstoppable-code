'use client';

import { createContext, useContext, type JSX, type ReactNode } from 'react';
import { backendApiBase } from '@/lib/backend-api/base';

/**
 * React context carrying the backend API base resolved server-side in
 * `layout.tsx` (from `resolveBackendApiBase()`). Delivered this way — rather
 * than as a `NEXT_PUBLIC_*` build-time inline — because the `apps/web` image is
 * built once per release and the rollout toggle must be a Helm values flip plus
 * a pod restart, per `docs/web-secrets-and-config.md`.
 *
 * This is a *convenience* over the same value the inline script publishes on
 * `window.__CANOPY_BACKEND_API_BASE__`; the default falls back to
 * `backendApiBase()` so there is one source of truth rather than two. Non-React
 * code (and module-scope code such as `lib/auth-client.ts`) must call
 * `backendApiBase()` / `fetchBackendUrl()` directly instead.
 *
 * Server components MUST NOT read this context; they call
 * `resolveBackendApiBase()` from `@/lib/backend-api/config`.
 */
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

/**
 * Read the backend API base from context. Falls back to the module singleton
 * (the inline-script global, else `/api`) when no provider is mounted, so this
 * never throws and never disagrees with `fetchBackendUrl()`.
 */
export function useBackendApiBase(): string {
  return useContext(BackendApiBaseContext) ?? backendApiBase();
}

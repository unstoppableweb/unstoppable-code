import {
  createContext,
  useCallback,
  useContext,
  useSyncExternalStore,
  type JSX,
  type ReactNode,
} from 'react';
import type {
  NavigationController,
  NavigationLocation,
} from '@canopy/app-core';

const NavigationControllerContext = createContext<NavigationController | null>(
  null,
);

export interface NavigationProviderProps {
  readonly controller: NavigationController;
  readonly children: ReactNode;
}

export function NavigationProvider({
  controller,
  children,
}: NavigationProviderProps): JSX.Element {
  return (
    <NavigationControllerContext.Provider value={controller}>
      {children}
    </NavigationControllerContext.Provider>
  );
}

export function useNavigationController(): NavigationController {
  const controller = useContext(NavigationControllerContext);
  if (!controller) {
    throw new Error(
      'useNavigationController must be used within a NavigationProvider',
    );
  }
  return controller;
}

export interface UseNavigationResult {
  readonly location: NavigationLocation;
  readonly navigate: (location: NavigationLocation) => void;
}

export function useNavigation(): UseNavigationResult {
  const controller = useNavigationController();
  const location = useSyncExternalStore(
    (onStoreChange) => controller.subscribe(() => onStoreChange()),
    () => controller.current,
    () => controller.current,
  );
  const navigate = useCallback(
    (next: NavigationLocation) => controller.navigate(next),
    [controller],
  );
  return { location, navigate };
}

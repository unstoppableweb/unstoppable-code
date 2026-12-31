import type {
  NavigationController,
  NavigationLocation,
  NavigationUnsubscribe,
} from '@canopy/app-core';
import { isNavigationPage } from '@canopy/app-core';
import { useNavigationStore } from '@/stores/navigationStore';

const WORKFLOWS_TAB_PAGES: ReadonlySet<string> = new Set([
  'workflows',
  'workflows-schedule',
  'workflows-library',
]);

function toSharedLocation(page: string): NavigationLocation {
  if (WORKFLOWS_TAB_PAGES.has(page)) return { page: 'pipelines' };
  return { page: isNavigationPage(page) ? page : 'main' };
}

export function createDesktopNavigationController(): NavigationController {
  let cached: NavigationLocation = toSharedLocation(
    useNavigationStore.getState().activePage,
  );
  const compute = (): NavigationLocation => {
    const next = toSharedLocation(useNavigationStore.getState().activePage);
    if (next.page !== cached.page) {
      cached = next;
    }
    return cached;
  };

  return {
    get current(): NavigationLocation {
      return compute();
    },
    navigate(location: NavigationLocation): void {
      useNavigationStore
        .getState()
        .navigate(
          location.page === 'pipelines'
            ? 'workflows'
            : location.page === 'overview'
              ? 'home'
              : location.page,
        );
    },
    subscribe(
      listener: (location: NavigationLocation) => void,
    ): NavigationUnsubscribe {
      return useNavigationStore.subscribe((state, prev) => {
        if (state.activePage !== prev.activePage) {
          listener(compute());
        }
      });
    },
  };
}

export const desktopNavigationController: NavigationController =
  createDesktopNavigationController();

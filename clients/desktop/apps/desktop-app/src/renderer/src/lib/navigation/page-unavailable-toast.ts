import {
  formatPageUnavailableMessage,
  getPageAvailability,
} from '@/lib/navigation/page-availability';
import type { NavigationPage } from '@canopy/desktop-shared/types';
import { useLabsExperimentsStore } from '@/stores/labsExperimentsStore';

export function notifyPageSwitchedOff(
  page: NavigationPage,
  openExperiments: () => void,
): void {
  const snapshot = useLabsExperimentsStore.getState().snapshot;
  if (snapshot?.ready !== true) return;
  const availability = getPageAvailability(page);
  if (availability.available || availability.reason !== 'experiment') return;
  const owner = snapshot.experiments.find((entry) =>
    entry.pages.includes(page),
  );
  if (owner?.listed !== true) return;
  const message = formatPageUnavailableMessage(availability);
  void Promise.all([
    import('@/stores/githubStore'),
    import('@/stores/toastStore'),
  ])
    .then(([{ useGitHubStore }, { toastStack }]) => {
      if (toastStack.getSnapshot().some((toast) => toast.message === message))
        return;
      useGitHubStore.getState().addToast(message, 'info', undefined, {
        forceInApp: true,
        suppressOsNotification: true,
        action: { label: 'Open Labs', onClick: openExperiments },
      });
    })
    .catch(() => undefined);
}

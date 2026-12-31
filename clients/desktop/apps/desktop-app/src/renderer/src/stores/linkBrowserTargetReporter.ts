import { useChatStore } from './chatStore';
import { useNavigationStore } from './navigationStore';

let started = false;
let lastSent: boolean | null = null;

export function isLinkBrowserTargetAvailable(): boolean {
  const navigation = useNavigationStore.getState();
  return (
    useChatStore.getState().selectedWorktree !== null &&
    navigation.activePage === 'main' &&
    !navigation.settingsOpen &&
    !navigation.remoteControlDialogOpen
  );
}

function publish(): void {
  const available = isLinkBrowserTargetAvailable();
  if (available === lastSent) return;
  lastSent = available;
  window.api.browser.reportLinkBrowserTarget({ available });
}

export function startLinkBrowserTargetReporter(): void {
  if (started) return;
  if (typeof window.api.browser.reportLinkBrowserTarget !== 'function') return;
  started = true;
  publish();
  useChatStore.subscribe((state, prev) => {
    if (state.selectedWorktree !== prev.selectedWorktree) publish();
  });
  useNavigationStore.subscribe((state, prev) => {
    if (
      state.activePage !== prev.activePage ||
      state.settingsOpen !== prev.settingsOpen ||
      state.remoteControlDialogOpen !== prev.remoteControlDialogOpen
    ) {
      publish();
    }
  });
}

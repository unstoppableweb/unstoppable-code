import { useGitHubStore } from '@/stores/githubStore';
import { useBrowserStore } from '@/stores/browserStore';
import { brandText } from '@/lib/brand';

function hostLabel(url: string): string {
  try {
    return new URL(url).hostname || url;
  } catch {
    return url;
  }
}

function allowAllSites(): void {
  useBrowserStore.getState().setLocalServersOnly(false);
  void window.api
    .savePreferences({ inAppBrowserLocalServersOnly: false })
    .then((preferences) => {
      useBrowserStore
        .getState()
        .setLocalServersOnly(preferences.inAppBrowserLocalServersOnly === true);
    })
    .catch(() => {
      useBrowserStore.getState().setLocalServersOnly(true);
    });
}

export function raiseLocalOnlyConflictToast(url: string): void {
  useGitHubStore
    .getState()
    .addToast(
      `${hostLabel(url)} opened in your system browser. ${brandText.appName} only allows local sites in its built-in browser.`,
      'warning',
      undefined,
      {
        title: 'Opened outside the built-in browser',
        action: { label: 'Allow all sites', onClick: allowAllSites },
        forceInApp: true,
      },
    );
}

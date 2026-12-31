import type { ShareToast } from '@canopy/ui-app/sharing';
import { useGitHubStore } from '@/stores/githubStore';
import type { ToastMeta } from '@/stores/toastStore';

export function postShareToast(toast: ShareToast): void {
  const meta: ToastMeta = {
    forceInApp: true,
    suppressOsNotification: true,
    ...(toast.blockMessageFromReplay === true
      ? { blockMessageFromReplay: true }
      : {}),
    ...(toast.link !== undefined
      ? { link: { url: toast.link, signedIn: true }, persistent: true }
      : {}),
  };
  useGitHubStore
    .getState()
    .addToast(toast.message, toast.tone, undefined, meta);
}

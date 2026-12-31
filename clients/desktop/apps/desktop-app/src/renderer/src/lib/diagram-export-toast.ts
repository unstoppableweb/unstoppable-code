import type { MermaidExportToast } from '@canopy/ui-shared/components';
import { useGitHubStore } from '@/stores/githubStore';
import type { ToastMeta } from '@/stores/toastStore';

export function postDiagramExportToast(toast: MermaidExportToast): void {
  const meta: ToastMeta = {
    forceInApp: true,
    suppressOsNotification: true,
    ...(toast.blockMessageFromReplay === true
      ? { blockMessageFromReplay: true }
      : {}),
    ...(toast.action !== undefined
      ? { action: { label: toast.action.label, onClick: toast.action.run } }
      : {}),
  };
  useGitHubStore
    .getState()
    .addToast(toast.message, toast.tone, undefined, meta);
}

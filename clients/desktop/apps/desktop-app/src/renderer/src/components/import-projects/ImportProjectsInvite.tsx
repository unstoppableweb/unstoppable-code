import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useEffect } from 'react';
import { brandText } from '@/lib/brand';
import { useGitHubStore } from '@/stores/githubStore';
import { openImportProjectsModal } from '@/stores/importProjectsModalStore';
import { detectedSources, importSourcesLabel } from './importProjectsCopy';

const INVITE_CHECK_DELAY_MS = 8_000;

export function ImportProjectsInvite(): null {
  useEffect(() => {
    let cancelled = false;
    const api = window.api.externalProjects;
    if (!api) return undefined;
    const timer = window.setTimeout(() => {
      void api
        .readInvite()
        .then(async (state) => {
          if (cancelled || !state.show) return;
          await api.acknowledgeInvite();
          const label = importSourcesLabel(
            await api
              .readProviderPresence()
              .then((presence) => detectedSources(presence.providers))
              .catch((error: unknown) => {
                reportClientAppError(error);
                return [];
              }),
          );
          if (cancelled) return;
          useGitHubStore
            .getState()
            .addToast(
              `Bring the projects and chats you already have in ${label} into ${brandText.appName}.`,
              'info',
              () => openImportProjectsModal({ source: 'invite' }),
              { title: 'Import projects', persistent: true },
            );
        })
        .catch(() => {});
    }, INVITE_CHECK_DELAY_MS);
    return (): void => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, []);
  return null;
}

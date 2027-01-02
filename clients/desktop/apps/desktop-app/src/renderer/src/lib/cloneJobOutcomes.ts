import type { CloneJobSnapshot } from '@canopy/desktop-shared/types';
import { useCloneJobsStore } from '@/stores/cloneJobsStore';
import { useGitHubStore } from '@/stores/githubStore';
import { useProjectsStore } from '@/stores/projectsStore';
import { addFailureToast } from '@/stores/toastStore';
import { unclassifiedToastError } from '@canopy/ui-shared/lib';

const announcedOutcomes = new Set<string>();

async function dismissAnnouncedCloneJob(jobId: string): Promise<void> {
  try {
    await window.api.dismissCloneJob(jobId);
  } catch {}
}

export function announceBackgroundCloneOutcomes(
  jobs: readonly CloneJobSnapshot[],
): void {
  for (const job of jobs) {
    if (!job.background) continue;
    const key = `${job.id}:${job.status}`;
    if (job.status === 'succeeded' && !announcedOutcomes.has(key)) {
      announcedOutcomes.add(key);
      const name = job.workspaceName ?? job.repoName;
      void (async (): Promise<void> => {
        try {
          await useProjectsStore.getState().loadProjects();
        } finally {
          useGitHubStore
            .getState()
            .addToast(`Added ${name}.`, 'success', undefined, {
              title: 'Clone finished',
              forceInApp: true,
            });
          void dismissAnnouncedCloneJob(job.id);
        }
      })();
    } else if (job.status === 'failed' && !announcedOutcomes.has(key)) {
      announcedOutcomes.add(key);
      addFailureToast({
        message: `Couldn't clone ${job.repoName}.`,
        error: unclassifiedToastError(),
        origin: {
          label: 'View clone progress',
          open: (): void => useCloneJobsStore.getState().open(),
        },
        meta: { title: 'Clone failed', forceInApp: true },
      });
    }
  }
}

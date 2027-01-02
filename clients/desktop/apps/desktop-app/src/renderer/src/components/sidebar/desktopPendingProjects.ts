import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { sidebarFailureMeta } from '@/lib/sidebar-failure-toast';
import { useMemo } from 'react';
import type { CloneJobSnapshot } from '@canopy/desktop-shared/types';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import {
  pendingCloneRowsVisible,
  pendingProjectsFromCloneJobs,
  type PendingCloneJobActions,
  type SidebarPendingProject,
} from '@canopy/ui-app';
import { useOnboardingImportsStore } from '@/components/onboarding/split-steps/onboardingImports';
import {
  jobsWithoutDrafts,
  useProjectCloneDrafts,
} from '@/stores/projectCloneDrafts';
import { useCloneJobsStore } from '@/stores/cloneJobsStore';
import { useGitHubStore } from '@/stores/githubStore';
import { useNavigationStore } from '@/stores/navigationStore';

async function dismissCloneJob(job: CloneJobSnapshot): Promise<void> {
  try {
    await window.api.dismissCloneJob(job.id);
  } catch (error) {
    reportClientAppError(error, { source: 'clone-job-dismiss' });
    useGitHubStore.getState().addToast(
      `“${job.repoName}” is still in the list.`,
      'error',
      undefined,
      sidebarFailureMeta({
        title: "Couldn't remove the project",
        caught: error,
        retry: () => dismissCloneJob(job),
      }),
    );
  }
}

const ACTIONS: PendingCloneJobActions<CloneJobSnapshot> = {
  onRetry: (job): void => {
    const navigation = useNavigationStore.getState();
    if (navigation.addWorkspaceModalOpen) return;
    navigation.openAddWorkspaceModal({ initialRepoUrl: job.remoteUrl });
  },
  onCancel: (job): Promise<void> => window.api.cancelCloneJob(job.id),
  onDismiss: dismissCloneJob,
};

export function useDesktopPendingProjects(
  context: WorkspaceContext | undefined,
  listedWorkspaceIds: ReadonlySet<string>,
): readonly SidebarPendingProject[] {
  const drafts = useProjectCloneDrafts((state) => state.rows);
  const jobs = useCloneJobsStore((state) => state.jobs);
  const onboarding = useOnboardingImportsStore((state) => state.rows);
  const visible = pendingCloneRowsVisible(context);
  return useMemo(
    () =>
      visible
        ? [
            ...drafts,
            ...onboarding,
            ...pendingProjectsFromCloneJobs(
              jobsWithoutDrafts(jobs, drafts),
              ACTIONS,
              visible,
              listedWorkspaceIds,
            ),
          ]
        : drafts,
    [drafts, jobs, onboarding, visible, listedWorkspaceIds],
  );
}

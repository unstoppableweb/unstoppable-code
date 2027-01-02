import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import { useGitHubStore } from '@/stores/githubStore';
import { useNavigationStore } from '@/stores/navigationStore';

export function showAutomationCreatedToast(
  activity: ScheduledActivity,
  workspaceName?: string,
): void {
  useGitHubStore.getState().addToast(
    'Scheduled workflow created',
    'success',
    (): void => {
      useNavigationStore.getState().openAutomationEdit({
        activityId: activity.id,
      });
    },
    { category: 'Automation', workspaceName },
  );
}

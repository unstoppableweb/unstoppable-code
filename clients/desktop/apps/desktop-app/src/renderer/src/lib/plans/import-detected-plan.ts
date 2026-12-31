import type {
  DetectedPlanEntry,
  TrackedPlanData,
} from '@canopy/desktop-shared/types';
import { useActivityStore } from '@/stores/activityStore';

export interface ImportDetectedPlanInput {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly entry: DetectedPlanEntry;
  readonly originChatId?: string;
}

export async function importDetectedPlan({
  projectId,
  worktreeId,
  entry,
  originChatId,
}: ImportDetectedPlanInput): Promise<TrackedPlanData | null> {
  const activity = useActivityStore.getState();
  const plan = await activity.importTrackedPlan(
    projectId,
    worktreeId,
    entry.sourceFilePath,
    entry.sourceRepoId,
    originChatId,
  );
  if (!plan) return null;
  try {
    await activity.updateDetectedPlan(projectId, worktreeId, entry.id, {
      status: 'imported',
      importedPlanId: plan.id,
    });
  } catch {}
  return plan;
}

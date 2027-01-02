import { useEffect } from 'react';
import { useActivityStore } from '@/stores/activityStore';
import type { DetectedPlansUpdatedEvent } from '@canopy/desktop-shared/types';

export function subscribeDetectedPlans(): () => void {
  return window.api.activity.onDetectedPlansUpdated(
    (event: DetectedPlansUpdatedEvent) => {
      useActivityStore
        .getState()
        .setDetectedPlans(event.projectId, event.worktreeId, event.entries);
    },
  );
}

export function useDetectedPlansSubscription(): void {
  useEffect(subscribeDetectedPlans, []);
}

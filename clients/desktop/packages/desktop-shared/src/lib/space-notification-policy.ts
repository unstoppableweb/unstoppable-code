import {
  evaluateSpaceNotification,
  type SpaceNotificationClass,
  type SpaceNotificationPolicyOutcome,
} from '@canopy/protocol/space-notifications';
import type {
  SpaceNotificationPolicySnapshot,
  SpaceNotificationScope,
} from '../types';

export function spaceNotificationScopeKey(
  scope: SpaceNotificationScope,
): string {
  return `${scope.projectId}\u001f${scope.worktreeId}`;
}

export function evaluateScopedSpaceNotification(
  snapshot: SpaceNotificationPolicySnapshot,
  scope: SpaceNotificationScope,
  eventClass: SpaceNotificationClass,
  occurredAtMs: number,
): SpaceNotificationPolicyOutcome {
  const space = snapshot.spaces[spaceNotificationScopeKey(scope)];
  if (!space) return 'eligible';
  return evaluateSpaceNotification(
    eventClass,
    {
      occurredAt: new Date(
        occurredAtMs + snapshot.serverOffsetMs,
      ).toISOString(),
    },
    space.transitions,
    space.override,
  );
}

export const EMPTY_SPACE_NOTIFICATION_POLICY_SNAPSHOT: SpaceNotificationPolicySnapshot =
  {
    accountKey: null,
    writesEnabled: false,
    serverOffsetMs: 0,
    syncedAt: null,
    spaces: {},
  };

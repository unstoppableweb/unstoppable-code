import type { SpaceNotificationClass } from '@canopy/protocol/space-notifications';
import {
  EMPTY_SPACE_NOTIFICATION_POLICY_SNAPSHOT,
  evaluateScopedSpaceNotification,
  spaceNotificationScopeKey,
} from '@canopy/desktop-shared/lib/space-notification-policy';
import type {
  SpaceNotificationPolicySnapshot,
  SpaceNotificationScope,
} from '@canopy/desktop-shared/types';

let current: SpaceNotificationPolicySnapshot =
  EMPTY_SPACE_NOTIFICATION_POLICY_SNAPSHOT;

export function publishSpaceNotificationPolicy(
  snapshot: SpaceNotificationPolicySnapshot,
): void {
  current = snapshot;
}

export function isSpaceNotificationDeliverable(
  scope: SpaceNotificationScope,
  eventClass: SpaceNotificationClass,
  occurredAtMs: number = Date.now(),
): boolean {
  return (
    evaluateScopedSpaceNotification(
      current,
      scope,
      eventClass,
      occurredAtMs,
    ) === 'eligible'
  );
}

export function notificationSpaceIdFor(
  scope: SpaceNotificationScope,
): string | undefined {
  return current.spaces[spaceNotificationScopeKey(scope)]?.notificationSpaceId;
}

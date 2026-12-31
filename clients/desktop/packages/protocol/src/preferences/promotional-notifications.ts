import type {
  PromotionalNotificationCategory,
  PromotionalNotificationPreferences,
} from './types';

export const DEFAULT_PROMOTIONAL_NOTIFICATIONS: PromotionalNotificationPreferences =
  {
    enabled: true,
    arbitrary: true,
  };

export function isPromotionalCategoryEnabled(
  preferences: PromotionalNotificationPreferences,
  category: PromotionalNotificationCategory,
): boolean {
  return preferences.enabled && preferences[category];
}

function readBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

export function normalizePromotionalNotifications(
  value: unknown,
  legacyActivationCategoryEnabled: boolean,
): PromotionalNotificationPreferences {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {
      enabled: DEFAULT_PROMOTIONAL_NOTIFICATIONS.enabled,
      arbitrary: legacyActivationCategoryEnabled,
    };
  }
  const raw: Record<string, unknown> = { ...value };
  return {
    enabled: readBoolean(
      raw.enabled,
      DEFAULT_PROMOTIONAL_NOTIFICATIONS.enabled,
    ),
    arbitrary: readBoolean(
      raw.arbitrary,
      DEFAULT_PROMOTIONAL_NOTIFICATIONS.arbitrary,
    ),
  };
}

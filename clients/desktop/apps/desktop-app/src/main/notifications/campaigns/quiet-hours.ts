import type { ActivationQuietHours } from '@canopy/desktop-shared/types';

function isValidHour(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 23;
}

export function isWithinQuietHours(
  now: Date,
  quietHours: ActivationQuietHours,
): boolean {
  if (!quietHours.enabled) return false;
  const { startHour, endHour } = quietHours;
  if (!isValidHour(startHour) || !isValidHour(endHour)) return false;
  if (startHour === endHour) return false;
  const hour = now.getHours();
  if (startHour < endHour) {
    return hour >= startHour && hour < endHour;
  }
  return hour >= startHour || hour < endHour;
}

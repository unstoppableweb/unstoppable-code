import { isOnboardingObject, normalizeTimestamp } from './shared';

export * from './github-star-prompt';

export interface PlanModeHintRecord {
  version: 1;
  generation: number;
  shownAt?: string;
  dismissedAt?: string;
  triedAt?: string;
}

export function normalizePlanModeHintRecord(
  value: unknown,
): PlanModeHintRecord | undefined {
  if (
    !isOnboardingObject(value) ||
    value.version !== 1 ||
    typeof value.generation !== 'number' ||
    !Number.isSafeInteger(value.generation) ||
    value.generation < 0
  ) {
    return undefined;
  }
  const result: PlanModeHintRecord = {
    version: 1,
    generation: value.generation,
  };
  for (const key of ['shownAt', 'dismissedAt', 'triedAt'] as const) {
    const timestamp = normalizeTimestamp(value[key]);
    if (timestamp !== undefined) result[key] = timestamp;
  }
  return result;
}

export function migrateLegacyPlanModeHintRecord(
  legacyProgress: unknown,
): PlanModeHintRecord {
  const result: PlanModeHintRecord = { version: 1, generation: 0 };
  const entries = isOnboardingObject(legacyProgress)
    ? legacyProgress.entries
    : undefined;
  const entry = isOnboardingObject(entries) ? entries['plan-mode'] : undefined;
  if (!isOnboardingObject(entry)) return result;
  const dismissedAt = normalizeTimestamp(entry.dismissedAt);
  const triedAt = normalizeTimestamp(entry.completedAt);
  if (dismissedAt !== undefined) result.dismissedAt = dismissedAt;
  if (triedAt !== undefined) result.triedAt = triedAt;
  return result;
}

export function mergePlanModeHintRecords(
  current: PlanModeHintRecord,
  incoming: PlanModeHintRecord,
): PlanModeHintRecord {
  if (incoming.generation < current.generation) return { ...current };
  if (incoming.generation > current.generation) return { ...incoming };
  const merged = { ...current };
  for (const key of ['shownAt', 'dismissedAt', 'triedAt'] as const) {
    const timestamp = incoming[key];
    if (
      timestamp !== undefined &&
      (merged[key] === undefined || timestamp > merged[key])
    ) {
      merged[key] = timestamp;
    }
  }
  return merged;
}

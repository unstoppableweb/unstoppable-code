import type { CanopyOrgBillingState } from './index';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizeOrgBillingState(
  value: unknown,
): CanopyOrgBillingState | null {
  if (
    !isRecord(value) ||
    typeof value.organizationId !== 'string' ||
    typeof value.organizationName !== 'string' ||
    typeof value.teamsEntitled !== 'boolean'
  ) {
    return null;
  }
  const trialEndedAt =
    typeof value.trialEndedAt === 'string' && value.trialEndedAt.trim().length
      ? value.trialEndedAt.trim()
      : undefined;
  return {
    organizationId: value.organizationId,
    organizationName: value.organizationName,
    teamsEntitled: value.teamsEntitled,
    ...(trialEndedAt ? { trialEndedAt } : {}),
  };
}

export function normalizeOrgBillingStates(
  value: unknown,
): CanopyOrgBillingState[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const result: CanopyOrgBillingState[] = [];
  for (const entry of value) {
    const normalized = normalizeOrgBillingState(entry);
    if (normalized) {
      result.push(normalized);
    }
  }
  return result;
}

export function cloneOrgBillingStates(
  value: CanopyOrgBillingState[] | undefined,
): CanopyOrgBillingState[] {
  return (value ?? []).map((entry) => ({ ...entry }));
}

export function isOrgTeamsLapsed(
  states: readonly CanopyOrgBillingState[] | undefined,
  organizationId: string,
): boolean {
  const entry = (states ?? []).find(
    (state) => state.organizationId === organizationId,
  );
  return entry ? !entry.teamsEntitled : false;
}

export function lapsedOrgNames(
  states: readonly CanopyOrgBillingState[] | undefined,
  organizationIds: readonly string[],
): string[] {
  const names: string[] = [];
  for (const organizationId of organizationIds) {
    const entry = (states ?? []).find(
      (state) => state.organizationId === organizationId,
    );
    if (
      entry &&
      !entry.teamsEntitled &&
      !names.includes(entry.organizationName)
    ) {
      names.push(entry.organizationName);
    }
  }
  return names;
}

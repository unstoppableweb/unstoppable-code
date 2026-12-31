import type { IssueTrackerInEffect } from '@canopy/protocol/canopy-core';

export const ISSUE_TRACKER_IN_EFFECT_ENV_SUFFIX = 'ISSUE_TRACKER_IN_EFFECT';

const UNREADABLE = 'unreadable';

export function issueTrackerInEffectEnvValue(
  inEffect: IssueTrackerInEffect | null,
): string {
  if (inEffect === null) return UNREADABLE;
  return inEffect.kind === 'automatic'
    ? ''
    : JSON.stringify({
        providerId: inEffect.providerId,
        site: inEffect.site ?? null,
      });
}

export function issueTrackerInEffectFromEnv(
  value: string | undefined,
): IssueTrackerInEffect {
  const saved = value?.trim() ?? '';
  if (saved === '') return { kind: 'automatic' };
  const chosen: unknown = saved === UNREADABLE ? null : JSON.parse(saved);
  if (typeof chosen === 'object' && chosen !== null) {
    const providerId: unknown = Reflect.get(chosen, 'providerId');
    const site: unknown = Reflect.get(chosen, 'site');
    if (
      typeof providerId === 'string' &&
      providerId !== '' &&
      (site === null || typeof site === 'string')
    )
      return { kind: 'provider', providerId, site };
  }
  throw new Error("Couldn't read which issue tracker this project uses.");
}

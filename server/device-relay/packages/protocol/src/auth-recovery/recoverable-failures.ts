import {
  isValidAuthDependencyFailure,
  type AuthDependencyFailure,
  type CanopyAuthFailureEventData,
} from './types';

export function isRecoverableAuthFailure(
  failure: AuthDependencyFailure,
): boolean {
  return (
    failure.recovery.kind !== 'none' && isValidAuthDependencyFailure(failure)
  );
}

export function selectRecoverableAuthFailures(
  event: CanopyAuthFailureEventData,
): AuthDependencyFailure[] {
  const candidates: AuthDependencyFailure[] = [
    event.failure,
    ...(event.failures ?? []),
  ];
  const seen = new Set<string>();
  const out: AuthDependencyFailure[] = [];
  for (const candidate of candidates) {
    if (!isRecoverableAuthFailure(candidate)) continue;
    if (seen.has(candidate.dependencyId)) continue;
    seen.add(candidate.dependencyId);
    out.push(candidate);
  }
  return out;
}

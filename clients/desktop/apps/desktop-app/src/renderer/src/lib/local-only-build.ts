export function isLocalOnlyBuild(): boolean {
  if (typeof window === 'undefined') return false;
  return window.api?.localOnlyBuild === true;
}

export function isSelfHostBuild(): boolean {
  if (typeof window === 'undefined') return false;
  return !isLocalOnlyBuild() && window.api?.selfHostBuild === true;
}

export function isEgressGuardedBuild(): boolean {
  return isLocalOnlyBuild() || isSelfHostBuild();
}

export function organizationProjectsAvailableInBuild(): boolean {
  return !isLocalOnlyBuild();
}

export function cloudAccountAvailableInBuild(): boolean {
  return !isLocalOnlyBuild();
}
